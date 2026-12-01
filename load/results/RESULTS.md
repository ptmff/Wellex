# Результаты нагрузочного теста (локальный стенд)

Сгенерировано `load/make-report.js` из `load/results/<mode>/*.json`.

## Режим `nolimit` (RATE_LIMIT_MAX_REQUESTS=1000000000 — общий лимитер фактически выключен)

| Эндпоинт | Соед. | Запросов | RPS | p50, мс | p95, мс | p99, мс | max, мс | 2xx | 429 | Доля ошибок (не 2xx + сокет/таймаут), % | Доля 429, % | CPU бэкенда, % | RSS пик, МБ |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `GET /api/v1/markets` | 10 | 93870 | 3128,0 | 2,95 | 4,47 | 6,00 | 64,7 | 93870 | 0 | 0,00 | 0,00 | 108,0 | 198,4 |
| `GET /api/v1/markets` | 50 | 101448 | 3380,5 | 14,26 | 20,10 | 24,56 | 59,4 | 101448 | 0 | 0,00 | 0,00 | 110,0 | 214,4 |
| `GET /api/v1/markets` | 100 | 101624 | 3386,3 | 28,35 | 37,48 | 47,79 | 614,1 | 101624 | 0 | 0,00 | 0,00 | 109,6 | 219,2 |
| `GET /api/v1/markets/:id` | 10 | 157868 | 5262,3 | 1,71 | 3,09 | 4,21 | 43,1 | 157868 | 0 | 0,00 | 0,00 | 111,5 | 203,8 |
| `GET /api/v1/markets/:id` | 50 | 188744 | 6289,4 | 7,34 | 11,17 | 16,76 | 175,9 | 188744 | 0 | 0,00 | 0,00 | 116,1 | 204,5 |
| `GET /api/v1/markets/:id` | 100 | 184332 | 6142,4 | 15,66 | 20,72 | 27,90 | 532,0 | 184332 | 0 | 0,00 | 0,00 | 117,9 | 210,4 |
| `GET /api/v1/orders/book/:marketId` | 10 | 132697 | 4421,8 | 1,89 | 3,60 | 7,81 | 54,9 | 132697 | 0 | 0,00 | 0,00 | 105,8 | 200,5 |
| `GET /api/v1/orders/book/:marketId` | 50 | 159980 | 5330,9 | 8,67 | 13,14 | 22,66 | 76,3 | 159980 | 0 | 0,00 | 0,00 | 114,7 | 206,5 |
| `GET /api/v1/orders/book/:marketId` | 100 | 161998 | 5390,9 | 17,19 | 24,33 | 56,29 | 293,1 | 161998 | 0 | 0,00 | 0,00 | 115,9 | 221,0 |
| `POST /api/v1/orders/:marketId` | 10 | 15548 | 518,3 | 18,63 | 24,83 | 36,29 | 82,0 | 15548 | 0 | 0,00 | 0,00 | 102,5 | 196,3 |
| `POST /api/v1/orders/:marketId` | 50 | 14427 | 480,7 | 99,98 | 134,44 | 162,61 | 222,5 | 14427 | 0 | 0,00 | 0,00 | 106,5 | 207,5 |
| `POST /api/v1/orders/:marketId` | 100 | 13386 | 446,1 | 216,70 | 283,21 | 340,88 | 491,0 | 13386 | 0 | 0,00 | 0,00 | 105,9 | 205,9 |

Машина и окружение (вывод `load/machine-info.sh` перед прогоном):

```
date: 2026-11-30T10:54:41+03:00
os: Debian GNU/Linux 13 (trixie), kernel 6.12.113+ x86_64
cpu: Intel(R) Xeon(R) Processor, 8 vCPU
ram: 15Gi total, 4.0Gi available at start
virtualization: container-other
node: v20.20.2
postgres: PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1) on x86_64-pc-linux-gnu
redis: v=8.0.2
autocannon: 8.0.0
load generator: same machine as backend/PG/Redis (loopback 127.0.0.1)
other processes on the shared machine (top by CPU):
%CPU   RSS COMMAND
76.5 130172 node
36.4 640388 node
11.3  7488 pod-daemon
10.3 29656 postgres
 5.7 38004 postgres
 5.1 125392 Wms.Api
 4.8 91904 node
rate limit: off (RATE_LIMIT_MAX_REQUESTS=1000000000)
```

## Режим `limit` (лимитер по умолчанию: 300 запросов / 60 с на ключ (по факту на IP, см. BUG-10))

| Эндпоинт | Соед. | Запросов | RPS | p50, мс | p95, мс | p99, мс | max, мс | 2xx | 429 | Доля ошибок (не 2xx + сокет/таймаут), % | Доля 429, % | CPU бэкенда, % | RSS пик, МБ |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `GET /api/v1/markets` | 10 | 134526 | 4482,7 | 1,90 | 3,92 | 5,93 | 54,2 | 0 | 134526 | 100,00 | 100,00 | 112,4 | 194,6 |
| `GET /api/v1/markets` | 50 | 107245 | 3573,6 | 11,17 | 29,62 | 41,40 | 105,1 | 300 | 106945 | 99,72 | 99,72 | 117,4 | 199,6 |
| `GET /api/v1/markets` | 100 | 124728 | 4156,2 | 20,06 | 48,50 | 63,03 | 805,2 | 0 | 124728 | 100,00 | 100,00 | 116,9 | 202,3 |
| `GET /api/v1/markets/:id` | 10 | 150758 | 5025,3 | 1,75 | 3,53 | 4,61 | 48,9 | 300 | 150458 | 99,80 | 99,80 | 113,9 | 194,9 |
| `GET /api/v1/markets/:id` | 50 | 147034 | 4899,5 | 9,59 | 14,09 | 18,39 | 235,2 | 300 | 146734 | 99,80 | 99,80 | 114,3 | 202,1 |
| `GET /api/v1/markets/:id` | 100 | 144642 | 4819,8 | 19,66 | 29,49 | 37,45 | 601,9 | 0 | 144642 | 100,00 | 100,00 | 114,1 | 213,2 |
| `GET /api/v1/orders/book/:marketId` | 10 | 142348 | 4744,9 | 1,83 | 3,75 | 4,82 | 47,7 | 300 | 142048 | 99,79 | 99,79 | 113,6 | 196,3 |
| `GET /api/v1/orders/book/:marketId` | 50 | 145693 | 4854,8 | 9,51 | 15,95 | 19,53 | 141,1 | 0 | 145693 | 100,00 | 100,00 | 113,7 | 204,7 |
| `GET /api/v1/orders/book/:marketId` | 100 | 149992 | 4998,1 | 19,03 | 27,29 | 35,19 | 631,5 | 300 | 149692 | 99,80 | 99,80 | 114,2 | 209,6 |
| `POST /api/v1/orders/:marketId` | 10 | 112188 | 3739,6 | 2,32 | 4,39 | 6,29 | 57,8 | 300 | 111888 | 99,73 | 99,73 | 113,0 | 199,9 |
| `POST /api/v1/orders/:marketId` | 50 | 116182 | 3871,4 | 12,29 | 16,62 | 22,04 | 219,0 | 0 | 116182 | 100,00 | 100,00 | 113,0 | 200,6 |
| `POST /api/v1/orders/:marketId` | 100 | 107493 | 3581,9 | 25,09 | 40,55 | 57,35 | 1738,5 | 300 | 107193 | 99,72 | 99,72 | 112,7 | 216,1 |

Машина и окружение (вывод `load/machine-info.sh` перед прогоном):

```
date: 2026-11-30T11:02:11+03:00
os: Debian GNU/Linux 13 (trixie), kernel 6.12.113+ x86_64
cpu: Intel(R) Xeon(R) Processor, 8 vCPU
ram: 15Gi total, 10Gi available at start
virtualization: container-other
node: v20.20.2
postgres: PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1) on x86_64-pc-linux-gnu
redis: v=8.0.2
autocannon: 8.0.0
load generator: same machine as backend/PG/Redis (loopback 127.0.0.1)
other processes on the shared machine (top by CPU):
%CPU   RSS COMMAND
74.9 125688 node
37.9 653452 node
11.3 29724 postgres
10.6  7516 pod-daemon
 8.1 29540 postgres
 4.7 125392 Wms.Api
 4.5 28924 postgres
rate limit: on (RATE_LIMIT_MAX_REQUESTS=default 300 / 60 s)
```
