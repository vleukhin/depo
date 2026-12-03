import { describe, expect, it } from "vitest";
import { placementInput } from "@/lib/validate";

// Пара «биржа — счёт»: у KuCoin/Bitget/Bybit — спотовый/основной, у Bitfinex — его
// кошельки. CHECK в БД пару не проверяет, это делает только placementInput.

const exchangeRow = (exchange: string, exchange_account: string) =>
  placementInput.safeParse({
    name: "Биржа",
    amount: 0,
    kind: "exchange",
    chain: "tron",
    exchange,
    exchange_account,
  });

const accountError = (r: ReturnType<typeof exchangeRow>) =>
  r.success ? undefined : r.error.issues.find((i) => i.path[0] === "exchange_account")?.message;

describe("placementInput: счёт биржи", () => {
  it("принимает кошельки Bitfinex", () => {
    for (const account of ["exchange", "margin", "lending", "capital_raise", "derivatives"]) {
      expect(exchangeRow("Bitfinex", account).success).toBe(true);
    }
  });

  it("принимает спотовый и основной счёт у остальных бирж", () => {
    expect(exchangeRow("Bitget", "spot").success).toBe(true);
    expect(exchangeRow("Bybit", "main").success).toBe(true);
  });

  it("отвергает счёт чужой биржи", () => {
    expect(accountError(exchangeRow("Bitfinex", "spot"))).toBe("У Bitfinex нет такого счёта");
    expect(accountError(exchangeRow("KuCoin", "derivatives"))).toBe("У KuCoin нет такого счёта");
  });

  it("без счёта — просит выбрать", () => {
    expect(
      accountError(
        placementInput.safeParse({ name: "Биржа", kind: "exchange", exchange: "Bitfinex", amount: 0 }),
      ),
    ).toBe("Выберите тип счёта");
  });
});
