import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bitfinexCurrency, fetchCoinBalanceMicro } from "@/lib/bitfinex";

// Клиент Bitfinex v2: сеть не трогаем, fetch подменяется ответами биржи.

type Wallet = [string, string, number, number, number | null, ...unknown[]];

const wallets = (rows: Wallet[]) => new Response(JSON.stringify(rows), { status: 200 });

// Так Bitfinex отвечает на прикладные ошибки (проверено на живом API).
const fail = (code: number, msg: string) =>
  new Response(JSON.stringify(["error", code, msg]), { status: 500 });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  process.env.BITFINEX_API_KEY = "test-key";
  process.env.BITFINEX_API_SECRET = "test-secret";
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const headersOf = (call: number) =>
  (fetchMock.mock.calls[call][1] as RequestInit).headers as Record<string, string>;

describe("bitfinex.fetchCoinBalanceMicro", () => {
  it("Exchange: подписывает POST к wallets и берёт AVAILABLE_BALANCE кошелька exchange/UST", async () => {
    fetchMock.mockResolvedValueOnce(
      wallets([
        ["exchange", "UST", 1250.5, 0, 1050.25, null, null],
        ["funding", "UST", 900, 0, 900, null, null],
        ["exchange", "TRX", 77, 0, 77, null, null],
      ]),
    );
    expect(await fetchCoinBalanceMicro("USDT", "exchange", "tron")).toBe(1_050_250_000);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.bitfinex.com/v2/auth/r/wallets");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");

    const h = headersOf(0);
    expect(h["bfx-apikey"]).toBe("test-key");
    expect(h["Content-Type"]).toBe("application/json");
    const expected = createHmac("sha384", "test-secret")
      .update("/api/v2/auth/r/wallets" + h["bfx-nonce"] + "{}")
      .digest("hex");
    expect(h["bfx-signature"]).toBe(expected);
  });

  it("Exchange: AVAILABLE_BALANCE = null — берётся BALANCE", async () => {
    fetchMock.mockResolvedValueOnce(wallets([["exchange", "UST", 300, 0, null]]));
    expect(await fetchCoinBalanceMicro("USDT", "exchange", "tron")).toBe(300_000_000);
  });

  it("Lending: кошелёк funding и BALANCE — выданное в займы не считается недостачей", async () => {
    fetchMock.mockResolvedValueOnce(
      wallets([
        ["exchange", "UST", 5, 0, 5],
        ["funding", "UST", 1000, 0.5, 120],
      ]),
    );
    expect(await fetchCoinBalanceMicro("USDT", "lending", "tron")).toBe(1_000_000_000);
  });

  it("Margin и Derivatives: оба тип margin, Derivatives — валюты с суффиксом F0", async () => {
    const rows: Wallet[] = [
      ["margin", "UST", 400, 0, 100],
      ["margin", "USTF0", 2500.75, 0, 300],
      ["margin", "ETHF0", 0.5, 0, 0.5],
      ["exchange", "UST", 9, 0, 9],
    ];
    fetchMock.mockImplementation(async () => wallets(rows));
    // BALANCE, а не AVAILABLE: обеспечение позиций — по-прежнему свои средства
    expect(await fetchCoinBalanceMicro("USDT", "margin", "tron")).toBe(400_000_000);
    expect(await fetchCoinBalanceMicro("USDT", "derivatives", "tron")).toBe(2_500_750_000);
    expect(await fetchCoinBalanceMicro("ETH", "derivatives", "ethereum")).toBe(500_000);
    // TRXF0 не бывает — газа в деривативах нет
    expect(await fetchCoinBalanceMicro("TRX", "derivatives", "tron")).toBe(0);
  });

  it("Capital Raise: кошелёк — строки с типом вне exchange/margin/funding", async () => {
    const rows: Wallet[] = [
      ["exchange", "UST", 9, 0, 9],
      ["funding", "UST", 8, 0, 8],
      ["capraise", "UST", 777, 0, 700],
    ];
    fetchMock.mockImplementation(async () => wallets(rows));
    expect(await fetchCoinBalanceMicro("USDT", "capital_raise", "tron")).toBe(777_000_000);
    // кошелёк в ответе есть, а TRX в нём нет — это 0, а не ошибка
    expect(await fetchCoinBalanceMicro("TRX", "capital_raise", "tron")).toBe(0);
  });

  it("Capital Raise: API не отдал такого кошелька — ошибка, а не 0 (сумма записи не затрётся)", async () => {
    fetchMock.mockResolvedValueOnce(wallets([["exchange", "UST", 9, 0, 9]]));
    await expect(fetchCoinBalanceMicro("USDT", "capital_raise", "tron")).rejects.toThrow(
      "Bitfinex: API не отдал кошелёк Capital Raise",
    );
  });

  it("счёт другой биржи («спотовый») — ошибка, запрос не уходит", async () => {
    await expect(fetchCoinBalanceMicro("USDT", "spot", "tron")).rejects.toThrow(
      "Bitfinex: нет счёта «spot» — выберите кошелёк Bitfinex",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("газ: TRX, ETH в Ethereum и ARBETH в Arbitrum — разные кошельки; BNB нет — 0", async () => {
    const rows: Wallet[] = [
      ["exchange", "TRX", 150.5, 0, 150.5],
      ["exchange", "ETH", 0.25, 0, 0.25],
      ["exchange", "ARBETH", 0.003, 0, 0.003],
    ];
    fetchMock.mockImplementation(async () => wallets(rows));
    expect(await fetchCoinBalanceMicro("TRX", "exchange", "tron")).toBe(150_500_000);
    expect(await fetchCoinBalanceMicro("ETH", "exchange", "ethereum")).toBe(250_000);
    expect(await fetchCoinBalanceMicro("ETH", "exchange", "arbitrum")).toBe(3_000);
    expect(await fetchCoinBalanceMicro("BNB", "exchange", "bsc")).toBe(0);
  });

  it("float-суммы переводятся в micro точно, пыль меньше micro — 0", async () => {
    fetchMock.mockResolvedValueOnce(wallets([["exchange", "UST", 1.13, 0, 1.13]]));
    // умножение 1.13 × 1e6 во float дало бы 1129999.99… и потеряло бы micro
    expect(await fetchCoinBalanceMicro("USDT", "exchange", "tron")).toBe(1_130_000);
    fetchMock.mockResolvedValueOnce(wallets([["exchange", "UST", 19788.6529257, 0, 19788.6529257]]));
    expect(await fetchCoinBalanceMicro("USDT", "exchange", "tron")).toBe(19_788_652_925);
    fetchMock.mockResolvedValueOnce(wallets([["exchange", "UST", 1e-7, 0, 1e-7]]));
    expect(await fetchCoinBalanceMicro("USDT", "exchange", "tron")).toBe(0);
    fetchMock.mockResolvedValueOnce(wallets([]));
    expect(await fetchCoinBalanceMicro("USDT", "exchange", "tron")).toBe(0);
  });

  it("отрицательный баланс — понятная ошибка, а не отрицательная сумма", async () => {
    fetchMock.mockResolvedValueOnce(wallets([["exchange", "UST", -12.3, 0, -12.3]]));
    await expect(fetchCoinBalanceMicro("USDT", "exchange", "tron")).rejects.toThrow(
      "Bitfinex: отрицательный баланс USDT",
    );
  });

  it("ошибка в виде [\"error\", код, сообщение] превращается в исключение с сообщением биржи", async () => {
    fetchMock.mockResolvedValueOnce(fail(10100, "apikey: invalid"));
    await expect(fetchCoinBalanceMicro("USDT", "exchange", "tron")).rejects.toThrow(
      "Bitfinex: apikey: invalid",
    );
  });

  it("лимит запросов — одна попытка и понятная ошибка (IP заблокирован на минуту)", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "ERR_RATE_LIMIT" }), { status: 429 }),
    );
    await expect(fetchCoinBalanceMicro("USDT", "exchange", "tron")).rejects.toThrow(
      "Bitfinex: превышен лимит запросов, IP заблокирован на минуту",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("HTTP-ошибка без JSON — понятная ошибка со статусом", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<html>502</html>", { status: 502 }));
    await expect(fetchCoinBalanceMicro("USDT", "exchange", "tron")).rejects.toThrow(
      "Bitfinex: HTTP 502",
    );
  });

  it("nonce строго растёт, даже если запросы идут в одну миллисекунду", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    fetchMock.mockImplementation(async () => wallets([]));
    await fetchCoinBalanceMicro("USDT", "exchange", "tron");
    await fetchCoinBalanceMicro("TRX", "exchange", "tron");
    const first = Number(headersOf(0)["bfx-nonce"]);
    const second = Number(headersOf(1)["bfx-nonce"]);
    expect(second).toBeGreaterThan(first);
    expect(second).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
  });

  it("без ключей — ошибка про переменные окружения, запрос не уходит", async () => {
    delete process.env.BITFINEX_API_SECRET;
    await expect(fetchCoinBalanceMicro("USDT", "exchange", "tron")).rejects.toThrow(
      "Не заданы переменные BITFINEX_API_KEY / BITFINEX_API_SECRET",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("bitfinex.bitfinexCurrency", () => {
  it("USDT — UST во всех сетях, ETH в Arbitrum — ARBETH, прочее как есть", () => {
    expect(bitfinexCurrency("USDT", "tron")).toBe("UST");
    expect(bitfinexCurrency("USDT", "arbitrum")).toBe("UST");
    expect(bitfinexCurrency("ETH", "ethereum")).toBe("ETH");
    expect(bitfinexCurrency("ETH", "arbitrum")).toBe("ARBETH");
    expect(bitfinexCurrency("TRX", "tron")).toBe("TRX");
  });
});
