// Взаимодействие с REST API биржи Bitfinex (API v2).
//
// Все приватные запросы — POST на https://api.bitfinex.com/v2/auth/…, подпись:
//   bfx-signature = hex(HMAC-SHA384(secret, "/api/" + path + nonce + body))
// где path — «v2/auth/r/wallets» (без ведущего слэша), body — та же JSON-строка,
// что уходит в теле запроса. nonce обязан строго расти от запроса к запросу в
// пределах ключа (здесь — микросекунды, потолок — MAX_SAFE_INTEGER). Поэтому ключ
// Депо нельзя делить с другой программой: её nonce в другой шкале навсегда
// перегонит наш, и Bitfinex начнёт отвечать «nonce: small».
//
// Модуль намеренно ничего не знает о сущностях приложения (funds/placements/БД) —
// это чистый клиент биржи. Достаточно ключа с правом Wallets → Read.

import { createHmac } from "node:crypto";

import type { Dispatcher } from "undici";

import { decimalToMicro } from "@/lib/money";
import { getExchangeDispatcher } from "@/lib/proxy";
import { ACCOUNTS_BY_EXCHANGE, type Chain, type ExchangeAccount } from "@/types";

const BASE_URL = "https://api.bitfinex.com";

function credentials(): { key: string; secret: string } {
  const key = process.env.BITFINEX_API_KEY;
  const secret = process.env.BITFINEX_API_SECRET;
  if (!key || !secret) {
    throw new Error("Не заданы переменные BITFINEX_API_KEY / BITFINEX_API_SECRET");
  }
  return { key, secret };
}

let lastNonce = 0;

/** Строго растущий nonce в микросекундах: два запроса в одну миллисекунду не совпадут. */
function nextNonce(): string {
  lastNonce = Math.max(Date.now() * 1000, lastNonce + 1);
  return String(lastNonce);
}

/** Лимит запросов: Bitfinex отвечает объектом `{"error":"ERR_RATE_LIMIT"}`, а не массивом. */
function isRateLimited(status: number, json: unknown): boolean {
  if (status === 429) return true;
  return (
    typeof json === "object" &&
    json !== null &&
    !Array.isArray(json) &&
    (json as { error?: unknown }).error === "ERR_RATE_LIMIT"
  );
}

/**
 * Подписанный приватный запрос к Bitfinex (`path` — вида «v2/auth/r/wallets»).
 * Прикладные ошибки приходят массивом `["error", код, "сообщение"]` с HTTP 500
 * (напр. `["error",10100,"apikey: invalid"]`). На лимит запросов не повторяем:
 * Bitfinex блокирует IP на 60 секунд, и повтор через пару секунд лишь продлил бы
 * проверку балансов, — сразу отдаём понятную ошибку.
 */
export async function authPost<T>(
  path: string,
  body: Record<string, unknown> = {},
): Promise<T> {
  const { key, secret } = credentials();
  const payload = JSON.stringify(body);
  const nonce = nextNonce();

  const res = await fetch(`${BASE_URL}/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "bfx-nonce": nonce,
      "bfx-apikey": key,
      "bfx-signature": createHmac("sha384", secret)
        .update(`/api/${path}${nonce}${payload}`)
        .digest("hex"),
    },
    body: payload,
    signal: AbortSignal.timeout(10_000),
    cache: "no-store",
    // dispatcher — опция undici (глобальный fetch на нём и построен); в типе
    // RequestInit её нет, поэтому приведение. undefined -> прямой fetch.
    dispatcher: getExchangeDispatcher(),
  } as RequestInit & { dispatcher?: Dispatcher });

  const json: unknown = await res.json().catch(() => null);
  if (isRateLimited(res.status, json)) {
    throw new Error("Bitfinex: превышен лимит запросов, IP заблокирован на минуту");
  }
  if (Array.isArray(json) && json[0] === "error") {
    throw new Error(`Bitfinex: ${json[2] || `ошибка ${json[1]}`}`);
  }
  if (!res.ok || json === null) {
    throw new Error(`Bitfinex: HTTP ${res.status}`);
  }
  return json as T;
}

// ================= БАЛАНСЫ =================

/**
 * Кошелёк из ответа /v2/auth/r/wallets — массив, а не объект:
 * [TYPE, CURRENCY, BALANCE, UNSETTLED_INTEREST, AVAILABLE_BALANCE, LAST_CHANGE, …].
 * Суммы — JSON-числа (float), не строки. TYPE — exchange / margin / funding
 * (как они соотносятся с кошельками интерфейса Bitfinex — см. selectWallets).
 */
export type BitfinexWallet = [
  type: string,
  currency: string,
  balance: number,
  unsettledInterest: number,
  availableBalance: number | null,
  ...rest: unknown[],
];

/** Все кошельки аккаунта по всем валютам: POST /v2/auth/r/wallets. */
export function fetchWallets(): Promise<BitfinexWallet[]> {
  return authPost<BitfinexWallet[]>("v2/auth/r/wallets");
}

/**
 * Код валюты Bitfinex для тикера монеты в сети записи. USDT у Bitfinex — «UST»,
 * один баланс на все сети депозита (TRC-20, ERC-20 и др.). ETH, внесённый через
 * Arbitrum, Bitfinex держит отдельной валютой «ARBETH» — это и есть газ для вывода
 * в Arbitrum. BNB на Bitfinex нет вовсе: такого кошелька не найдётся, баланс — 0.
 */
export function bitfinexCurrency(coin: string, chain: Chain): string {
  if (coin === "USDT") return "UST";
  if (coin === "ETH" && chain === "arbitrum") return "ARBETH";
  return coin;
}

/**
 * Сумма-float -> micro. Через строку и decimalToMicro, а не умножением: 1.13 × 1e6
 * во float даёт 1129999.99…, и отбрасывание знаков потеряло бы micro. Меньше micro
 * String() пишет экспонентой («1e-7»), а в micro это всё равно 0 — как и «-0».
 */
function amountToMicro(value: number, coin: string): number {
  if (!Number.isFinite(value)) throw new Error(`Bitfinex: некорректная сумма ${coin}`);
  if (Math.abs(value) < 1e-6) return 0;
  if (value < 0) throw new Error(`Bitfinex: отрицательный баланс ${coin}`);
  return decimalToMicro(String(value));
}

// Типы кошельков, которые описаны в документации /v2/auth/r/wallets.
const DOCUMENTED_TYPES = new Set(["exchange", "margin", "funding"]);

/**
 * Строки ответа, относящиеся к кошельку Bitfinex `account` и валюте `currency`
 * (код Bitfinex). Как кошельки из интерфейса Bitfinex выглядят в API:
 * - Exchange — тип `exchange`;
 * - Margin — тип `margin`, обычные валюты (`UST`);
 * - Derivatives — тоже тип `margin`, но валюты с суффиксом F0 (`USTF0` — USDt
 *   в деривативах; так это описано в документации перевода между кошельками);
 * - Lending — тип `funding`;
 * - Capital Raise — тип в документации не описан, поэтому кошелёк — всё, что
 *   вне трёх описанных типов. Если таких строк нет совсем, API кошелёк не отдал
 *   (или он пуст): бросаем ошибку, чтобы не затереть сумму записи нулём.
 */
function selectWallets(
  wallets: BitfinexWallet[],
  account: ExchangeAccount,
  currency: string,
): BitfinexWallet[] {
  const pick = (type: string, code: string) =>
    wallets.filter(([t, c]) => t === type && c === code);
  switch (account) {
    case "exchange":
      return pick("exchange", currency);
    case "margin":
      return pick("margin", currency);
    case "derivatives":
      return pick("margin", `${currency}F0`);
    case "lending":
      return pick("funding", currency);
    case "capital_raise": {
      const own = wallets.filter(([t]) => !DOCUMENTED_TYPES.has(t));
      if (own.length === 0) {
        throw new Error("Bitfinex: API не отдал кошелёк Capital Raise");
      }
      return own.filter(([, c]) => c === currency);
    }
    default:
      throw new Error(`Bitfinex: нет счёта «${account}» — выберите кошелёк Bitfinex`);
  }
}

/**
 * Баланс произвольной монеты (тикер приложения: USDT, TRX, ETH…) в кошельке
 * Bitfinex `account`, в целых micro-единицах (монета × 1 000 000). Если монеты в
 * кошельке нет — 0.
 *
 * Exchange — `AVAILABLE_BALANCE` (без заблокированного в ордерах — как спотовый
 * `available` у KuCoin/Bitget); если Bitfinex не посчитал доступное (null) —
 * `BALANCE`. Остальные кошельки — `BALANCE`: в Lending `AVAILABLE_BALANCE` не
 * включает выданное в займы, в Margin/Derivatives — обеспечение позиций, а эти
 * средства по-прежнему свои, и сверка не должна видеть в них недостачу.
 */
export async function fetchCoinBalanceMicro(
  coin: string,
  account: ExchangeAccount,
  chain: Chain,
): Promise<number> {
  if (!ACCOUNTS_BY_EXCHANGE.Bitfinex.includes(account)) {
    throw new Error(`Bitfinex: нет счёта «${account}» — выберите кошелёк Bitfinex`);
  }
  const wallets = await fetchWallets();
  return selectWallets(wallets, account, bitfinexCurrency(coin, chain)).reduce(
    (sum, [, , balance, , available]) => {
      const amount = account === "exchange" ? (available ?? balance) : balance;
      return sum + amountToMicro(amount, coin);
    },
    0,
  );
}
