import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { z } from 'zod';
import { db } from '../../database/connection';
import { config } from '../../config';
import {
  AppError,
  ErrorCode,
  ConflictError,
  UnauthorizedError,
  ValidationError,
} from '../../common/errors';
import { logger } from '../../common/logger';
import { userCache } from '../../infrastructure/redis/cache.service';
import { LEGAL_DOCS_VERSION } from '../../common/legal.constants';

// ─────────────────────────────────────────────────────────────────
// DTOs
// ─────────────────────────────────────────────────────────────────

export const RegisterDto = z.object({
  email: z.string().email().max(255).toLowerCase(),
  username: z
    .string()
    .min(3)
    .max(50)
    .regex(/^[a-zA-Z0-9_-]+$/, 'Username can only contain letters, numbers, underscores and hyphens'),
  password: z
    .string()
    .min(8)
    .max(100)
    .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
    .regex(/[0-9]/, 'Password must contain at least one number'),
  displayName: z.string().min(1).max(100).optional(),
  legalConsent: z.literal(true, {
    errorMap: () => ({
      message: 'You must accept the Terms of Use and Privacy Policy',
    }),
  }),
  legalDocsVersion: z.string().min(1).max(32).optional(),
});

export const LoginDto = z.object({
  email: z.string().email().toLowerCase(),
  password: z.string().min(1),
});

export const RefreshTokenDto = z.object({
  refreshToken: z.string().min(1),
});

export type RegisterInput = z.infer<typeof RegisterDto>;
export type LoginInput = z.infer<typeof LoginDto>;

interface JwtPayload {
  sub: string;
  role: string;
  jti: string;
}

interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

interface AuthResult extends TokenPair {
  user: {
    id: string;
    email: string;
    username: string;
    displayName: string | null;
    role: string;
  };
}

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MINUTES = 15;

export class AuthService {
  async register(input: RegisterInput, ipAddress?: string): Promise<AuthResult> {
    const validated = RegisterDto.parse(input);

    const docsVersion = validated.legalDocsVersion ?? LEGAL_DOCS_VERSION;
    if (docsVersion !== LEGAL_DOCS_VERSION) {
      throw new ValidationError(
        `Legal documents version mismatch. Expected ${LEGAL_DOCS_VERSION}`,
      );
    }

    // Check for existing user
    const existingUser = await db('users')
      .where('email', validated.email)
      .orWhere('username', validated.username)
      .first();

    if (existingUser) {
      if (existingUser.email === validated.email) {
        throw new ConflictError('Email already in use');
      }
      throw new ConflictError('Username already taken');
    }

    const passwordHash = await bcrypt.hash(validated.password, 12);

    const user = await db.transaction(async (trx) => {
      const [newUser] = await trx('users')
        .insert({
          email: validated.email,
          username: validated.username,
          password_hash: passwordHash,
          display_name: validated.displayName ?? validated.username,
          role: 'user',
          status: 'active',
          legal_consent_at: db.fn.now(),
          legal_docs_version: docsVersion,
          legal_consent_ip: ipAddress ?? null,
        })
        .returning('*');

      // Create initial balance
      await trx('balances').insert({
        user_id: newUser.id,
        available: config.INITIAL_USER_BALANCE.toFixed(8),
        reserved: '0',
        total: config.INITIAL_USER_BALANCE.toFixed(8),
        available_cash: config.INITIAL_USER_BALANCE.toFixed(8),
        reserved_cash: '0',
        currency: config.CURRENCY_CODE,
      });

      await trx('balance_transactions').insert({
        user_id: newUser.id,
        type: 'signup_bonus',
        amount: config.INITIAL_USER_BALANCE.toFixed(8),
        balance_before: '0',
        balance_after: config.INITIAL_USER_BALANCE.toFixed(8),
        description: `Welcome bonus ${config.INITIAL_USER_BALANCE} ${config.CURRENCY_CODE}`,
      });

      return newUser;
    });

    logger.info('User registered', { userId: user.id, email: user.email });

    const tokens = await this.generateTokenPair(user.id, user.role);

    return {
      ...tokens,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        displayName: user.display_name,
        role: user.role,
      },
    };
  }

  async login(input: LoginInput, ip?: string): Promise<AuthResult> {
    const validated = LoginDto.parse(input);

    const user = await db('users').where('email', validated.email).first();

    if (!user) {
      // Timing-safe: still compute hash to prevent timing attacks
      await bcrypt.compare(validated.password, '$2b$12$invalidhashfortimingattackprevention');
      throw new AppError(ErrorCode.INVALID_CREDENTIALS, 'Invalid credentials', 401);
    }

    // Check account lock
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      const minutesLeft = Math.ceil(
        (new Date(user.locked_until).getTime() - Date.now()) / 60000
      );
      throw new AppError(
        ErrorCode.ACCOUNT_LOCKED,
        `Account locked. Try again in ${minutesLeft} minutes`,
        401
      );
    }

    if (user.status === 'suspended') {
      throw new AppError(ErrorCode.ACCOUNT_SUSPENDED, 'Account suspended', 403);
    }

    if (user.status === 'banned') {
      throw new AppError(ErrorCode.FORBIDDEN, 'Account banned', 403);
    }

    const isPasswordValid = await bcrypt.compare(validated.password, user.password_hash);

    if (!isPasswordValid) {
      const newFailedAttempts = (user.failed_login_attempts ?? 0) + 1;

      const updateData: Record<string, any> = {
        failed_login_attempts: newFailedAttempts,
        updated_at: new Date(),
      };

      if (newFailedAttempts >= MAX_FAILED_ATTEMPTS) {
        const lockedUntil = new Date(Date.now() + LOCK_DURATION_MINUTES * 60 * 1000);
        updateData.locked_until = lockedUntil;
        logger.warn('Account locked due to failed attempts', { userId: user.id, ip });
      }

      await db('users').where('id', user.id).update(updateData);

      throw new AppError(ErrorCode.INVALID_CREDENTIALS, 'Invalid credentials', 401);
    }

    // Reset failed attempts on success
    await db('users').where('id', user.id).update({
      failed_login_attempts: 0,
      locked_until: null,
      last_login_at: new Date(),
      last_login_ip: ip ?? null,
      updated_at: new Date(),
    });

    logger.info('User logged in', { userId: user.id, ip });

    const tokens = await this.generateTokenPair(user.id, user.role, ip);

    return {
      ...tokens,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        displayName: user.display_name,
        role: user.role,
      },
    };
  }

  async refreshToken(token: string): Promise<TokenPair> {
    const tokenHash = this.hashToken(token);

    const outcome = await db.transaction(async (trx) => {
      // Lock the row or skip if a concurrent refresh already holds it, so two
      // in-flight rotations cannot both issue a new token. A loser that skipped
      // the lock must not run reuse detection: that would revoke the winner.
      const storedToken = await trx('refresh_tokens')
        .where('token_hash', tokenHash)
        .forUpdate()
        .skipLocked()
        .first();

      if (!storedToken) {
        const existing = await trx('refresh_tokens').where('token_hash', tokenHash).first();
        if (!existing) {
          throw new UnauthorizedError('Invalid refresh token');
        }
        if (!existing.is_revoked && new Date(existing.expires_at) < new Date()) {
          throw new AppError(ErrorCode.TOKEN_EXPIRED, 'Refresh token expired', 401);
        }
        throw new UnauthorizedError('Invalid refresh token');
      }

      if (storedToken.is_revoked) {
        // A concurrent refresh may have just claimed this row (loser arrived
        // after the winner committed). Do not treat that as theft or the
        // winner's new token would be revoked. After this short window,
        // presenting the old token is reuse and the whole family is revoked.
        const revokedAt = new Date(storedToken.updated_at).getTime();
        if (Number.isFinite(revokedAt) && Date.now() - revokedAt < 2000) {
          throw new UnauthorizedError('Invalid refresh token');
        }
        // Token reuse detection - revoke all tokens for this user.
        // Return a marker so the transaction COMMITS; throwing here would roll back the revoke.
        await trx('refresh_tokens')
          .where('user_id', storedToken.user_id)
          .update({ is_revoked: true });
        return { kind: 'reuse' as const, userId: storedToken.user_id as string };
      }

      if (new Date(storedToken.expires_at) < new Date()) {
        throw new AppError(ErrorCode.TOKEN_EXPIRED, 'Refresh token expired', 401);
      }

      // Atomic rotation: only the holder of this lock can claim the token.
      const [claimed] = await trx('refresh_tokens')
        .where({ id: storedToken.id, is_revoked: false })
        .update({
          is_revoked: true,
          updated_at: new Date(),
        })
        .returning('*');

      if (!claimed) {
        throw new UnauthorizedError('Invalid refresh token');
      }

      const user = await trx('users').where('id', storedToken.user_id).first();
      if (!user || user.status !== 'active') {
        throw new UnauthorizedError('User account inactive');
      }

      const tokens = await this.generateTokenPair(user.id, user.role, undefined, trx);
      return { kind: 'ok' as const, tokens };
    });

    if (outcome.kind === 'reuse') {
      logger.warn('Refresh token reuse detected - all tokens revoked', {
        userId: outcome.userId,
      });
      throw new UnauthorizedError('Token reuse detected');
    }
    return outcome.tokens;
  }

  async logout(userId: string, refreshToken?: string): Promise<void> {
    if (refreshToken) {
      const tokenHash = this.hashToken(refreshToken);
      await db('refresh_tokens').where('token_hash', tokenHash).update({
        is_revoked: true,
        updated_at: new Date(),
      });
    } else {
      // Logout all devices
      await db('refresh_tokens')
        .where('user_id', userId)
        .update({ is_revoked: true, updated_at: new Date() });
    }

    await userCache.del(`user:${userId}`);
  }

  verifyAccessToken(token: string): JwtPayload {
    try {
      const payload = jwt.verify(token, config.JWT_ACCESS_SECRET) as JwtPayload;
      return payload;
    } catch (err) {
      if ((err as any).name === 'TokenExpiredError') {
        throw new AppError(ErrorCode.TOKEN_EXPIRED, 'Access token expired', 401);
      }
      throw new AppError(ErrorCode.TOKEN_INVALID, 'Invalid access token', 401);
    }
  }

  private async generateTokenPair(
    userId: string,
    role: string,
    ip?: string,
    exec: typeof db = db
  ): Promise<TokenPair> {
    const jti = crypto.randomUUID();

    const accessToken = jwt.sign(
      { sub: userId, role, jti } satisfies JwtPayload,
      config.JWT_ACCESS_SECRET,
      { expiresIn: config.JWT_ACCESS_EXPIRES_IN } as any
    );

    const refreshTokenValue = crypto.randomBytes(64).toString('hex');
    const tokenHash = this.hashToken(refreshTokenValue);

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7); // 7 days

    await exec('refresh_tokens').insert({
      user_id: userId,
      token_hash: tokenHash,
      ip_address: ip ?? null,
      expires_at: expiresAt,
    });

    // Clean up old expired tokens periodically
    if (Math.random() < 0.05) {
      db('refresh_tokens')
        .where('expires_at', '<', new Date())
        .orWhere({ is_revoked: true })
        .delete()
        .catch((err) => logger.warn('Token cleanup failed', { error: err.message }));
    }

    return {
      accessToken,
      refreshToken: refreshTokenValue,
      expiresIn: 15 * 60, // 15 minutes in seconds
    };
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  async changePassword(userId: string, input: { currentPassword: string; newPassword: string }): Promise<void> {
    const parsed = z
      .object({
        currentPassword: z.string().min(1),
        newPassword: RegisterDto.shape.password,
      })
      .parse(input);

    const user = await db('users').where('id', userId).first();
    if (!user) throw new UnauthorizedError();

    const ok = await bcrypt.compare(parsed.currentPassword, user.password_hash);
    if (!ok) throw new UnauthorizedError('Current password is incorrect');

    const passwordHash = await bcrypt.hash(parsed.newPassword, 12);
    await db('users').where('id', userId).update({ password_hash: passwordHash, updated_at: new Date() });
    await db('refresh_tokens').where({ user_id: userId }).update({ is_revoked: true });
    logger.info('Password changed', { userId });
  }
}
