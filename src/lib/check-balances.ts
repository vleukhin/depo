import { CHAIN_META, isChainAddress, isEvmChain } from "@/lib/chains";
import {
  listExchangePlacements,
  listPlacementsWithAddress,
  updateBalancesFromChain,
  upsertTodayNativeSnapshots,
} from "@/lib/repo";
import { fetchTrxBalance, fetchUsdtBalance as fetchTronUsdtBalance } from "@/lib/tron";
import { fetchNativeBalance, fetchUsdtBalance as fetchEvmUsdtBalance } from "@/lib/evm";
import { fetchCoinBalanceMicro as fetchKucoinCoin } from "@/lib/kucoin";
import { fetchCoinBalanceMicro as fetchBitgetCoin } from "@/lib/bitget";
import { fetchCoinBalanceMicro as fetchBybitCoin } from "@/lib/bybit";
import { fetchCoinBalanceMicro as fetchBitfinexCoin } from "@/lib/bitfinex";
import type { Chain, CheckBalancesResult, Exchange, ExchangeAccount } from "@/types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// `chain` нужен биржам, у которых одна монета в разных сетях — разные балансы
// (Bitfinex: ETH и ARBETH); остальные его игнорируют.
type ExchangeFetcher = (coin: string, account: ExchangeAccount, chain: Chain) => Promise<number>;

/**
 * Фетчер биржи со счетами «спотовый/основной». Чужой счёт (кошелёк Bitfinex) сюда
 * попадает, только если запись в БД минула placementInput, — отвечаем ошибкой, а не
 * читаем молча основной счёт.
 */
function spotOrMain(
  exchange: Exchange,
  fetch: (coin: string, account: "spot" | "main") => Promise<number>,
): ExchangeFetcher {
  return (coin, account) => {
    if (account !== "spot" && account !== "main") {
      throw new Error(`${exchange}: нет счёта «${account}»`);
    }
    return fetch(coin, account);
  };
}

const EXCHANGE_FETCHERS: Record<Exchange, ExchangeFetcher> = {
  KuCoin: spotOrMain("KuCoin", fetchKucoinCoin),
  Bitget: spotOrMain("Bitget", fetchBitgetCoin),
  Bybit: spotOrMain("Bybit", fetchBybitCoin),
  Bitfinex: fetchBitfinexCoin,
};

/**
 * Балансы кошелька в его сети: USDT (идёт в amount) и нативная монета
 * («газ», идёт в native_amount), обе в micro-единицах.
 */
function fetchWalletBalances(
  chain: Chain,
  address: string,
): Promise<[usdt: number, native: number]> {
  return isEvmChain(chain)
    ? Promise.all([fetchEvmUsdtBalance(chain, address), fetchNativeBalance(chain, address)])
    : Promise.all([fetchTronUsdtBalance(address), fetchTrxBalance(address)]);
}

/**
 * Пауза между кошельками: у TronGrid без ключа жёсткий лимит, публичные
 * EVM-ноды такого не требуют.
 */
function walletPause(chain: Chain): number {
  if (isEvmChain(chain)) return 100;
  return process.env.TRONGRID_API_KEY ? 100 : 600;
}

/**
 * Обновляет балансы всех записей из сети/с бирж и апсертит снимки суммарного
 * газа за сегодня. Общая логика ручной проверки (кнопка в UI) и ежедневного
 * крона (/api/cron/snapshot).
 */
export async function checkAllBalances(): Promise<CheckBalancesResult> {
  const result: CheckBalancesResult = { checked: 0, failed: [], skipped: 0 };

  // Кошельки: USDT и нативная монета по адресу — TronGrid либо EVM-RPC.
  for (const { id, name, chain, address } of await listPlacementsWithAddress()) {
    if (!isChainAddress(chain, address)) {
      result.skipped++;
      continue;
    }
    try {
      const [usdt, native] = await fetchWalletBalances(chain, address);
      await updateBalancesFromChain(id, usdt, native);
      result.checked++;
    } catch (err) {
      result.failed.push({
        id,
        name,
        error: err instanceof Error ? err.message : "Ошибка запроса",
      });
    }
    await sleep(walletPause(chain));
  }

  // Биржи: USDT и нативная монета сети записи через приватный API
  // (KuCoin/Bitget/Bybit/Bitfinex).
  for (const { id, name, chain, exchange, exchange_account } of await listExchangePlacements()) {
    try {
      const fetchCoin = EXCHANGE_FETCHERS[exchange];
      const usdt = await fetchCoin("USDT", exchange_account, chain);
      const native = await fetchCoin(CHAIN_META[chain].native, exchange_account, chain);
      await updateBalancesFromChain(id, usdt, native);
      result.checked++;
    } catch (err) {
      result.failed.push({
        id,
        name,
        error: err instanceof Error ? err.message : "Ошибка запроса",
      });
    }
    await sleep(250);
  }

  await upsertTodayNativeSnapshots();

  return result;
}
