export const SERVICES = ["Lets", "Mate", "N-Obmen", "Currex"] as const;
export type Service = (typeof SERVICES)[number];

// Свободные средства: внешний кошелёк или счёт на бирже.
export type PlacementKind = "wallet" | "exchange";

// Сеть записи: определяет источник баланса, формат адреса и нативную монету
// («газ»). Из этого списка собираются CHECK-констрейнты placements.chain и
// native_snapshots.chain (lib/db.ts); параметры сетей — в CHAIN_META (lib/chains.ts).
export const CHAINS = ["tron", "bsc", "ethereum", "arbitrum"] as const;
export type Chain = (typeof CHAINS)[number];

// Сети с EVM-совместимым RPC (всё, кроме TRON).
export type EvmChain = Exclude<Chain, "tron">;

// Биржи, счета и иконки: из этих списков собираются CHECK-констрейнты
// placements.exchange, placements.exchange_account и placements.icon (lib/db.ts) —
// новая запись пересобирает таблицу в migrate().
export const EXCHANGES = ["KuCoin", "Bitget", "Bybit", "Bitfinex"] as const;
export type Exchange = (typeof EXCHANGES)[number];

// Все счета всех бирж: «спотовый/основной» у KuCoin/Bitget/Bybit плюс кошельки
// Bitfinex под их собственными именами. Какой биржи какой — ACCOUNTS_BY_EXCHANGE.
export const EXCHANGE_ACCOUNTS = [
  "spot",
  "main",
  "exchange",
  "margin",
  "lending",
  "capital_raise",
  "derivatives",
] as const;
export type ExchangeAccount = (typeof EXCHANGE_ACCOUNTS)[number];

// Счета каждой биржи; пару «биржа — счёт» проверяет placementInput (lib/validate.ts),
// форма показывает только счета выбранной биржи.
export const ACCOUNTS_BY_EXCHANGE: Record<Exchange, readonly ExchangeAccount[]> = {
  KuCoin: ["spot", "main"],
  Bitget: ["spot", "main"],
  Bybit: ["spot", "main"],
  Bitfinex: ["exchange", "margin", "lending", "capital_raise", "derivatives"],
};

// Иконка записи — выбирается вручную в настройках. null — без иконки.
export const PLACEMENT_ICONS = [
  "kucoin",
  "bitget",
  "bybit",
  "bitfinex",
  "onekey",
  "tangem",
] as const;
export type PlacementIconId = (typeof PLACEMENT_ICONS)[number];

// Цвет тега — из фиксированной палитры (CSS-переменные --tag-* в globals.css).
// Список дублируется в CHECK-констрейнте таблицы tags (lib/db.ts).
export const TAG_COLORS = [
  "violet",
  "indigo",
  "blue",
  "teal",
  "green",
  "amber",
  "orange",
  "red",
  "pink",
  "slate",
] as const;
export type TagColor = (typeof TAG_COLORS)[number];

export interface Tag {
  id: number;
  name: string;
  color: TagColor;
  created_at: string;
  updated_at: string;
}

// Тег со счётчиком использования — в таком виде его отдают все эндпоинты /api/tags.
export interface TagWithUsage extends Tag {
  usage_count: number; // сколько активных записей помечено тегом
}

// Суммы во всех типах ниже — в десятичных USDT (micro-USDT остаётся внутри БД).
export interface Fund {
  id: number;
  name: string;
  amount: number;
  created_at: string;
  updated_at: string;
}

// Запись журнала изменений состава депо (средств). Суммы — десятичные USDT.
export type FundChangeAction = "create" | "update" | "delete";
export interface FundChange {
  id: number;
  fund_id: number; // id средства; само средство могло быть уже удалено
  action: FundChangeAction;
  name: string; // название после изменения (у удаления — на момент удаления)
  prev_name: string | null; // прежнее название — только если средство переименовали
  amount: number; // сумма после изменения (у удаления 0)
  prev_amount: number | null; // сумма до изменения (у создания null)
  delta: number; // amount − prev_amount (у создания — вся сумма, у удаления — минус вся)
  total_after: number; // сумма всех средств сразу после изменения
  created_at: string; // UTC, "YYYY-MM-DD HH:MM:SS"
}

export interface Placement {
  id: number;
  name: string;
  amount: number;
  kind: PlacementKind;
  chain: Chain; // сеть записи: адрес кошелька / монета газа на бирже
  address: string | null; // только для kind = 'wallet'
  exchange: Exchange | null; // только для kind = 'exchange'
  exchange_account: ExchangeAccount | null; // тип счёта на бирже
  icon: PlacementIconId | null; // иконка записи (выбирается вручную), NULL — без иконки
  comment: string | null;
  chain_checked_at: string | null; // когда сумма обновлялась из сети/с биржи, NULL — никогда
  native_amount: number | null; // баланс нативной монеты своей сети (в монетах), NULL — не проверяли
  tags: Tag[]; // теги записи по алфавиту; заполняет репозиторий отдельным запросом
  deleted_at: string | null; // мягкое удаление: NULL — активно
  created_at: string;
  updated_at: string;
}

// Перевод USDT для попапа истории транзакций кошелька. Сумма — десятичные USDT.
export interface UsdtTransfer {
  tx_id: string; // хэш транзакции
  from: string; // отправитель (адрес в сети кошелька)
  to: string; // получатель (адрес в сети кошелька)
  amount: number; // сумма перевода в десятичных единицах токена
  symbol: string; // тикер токена (USDT)
  timestamp: number; // время блока, мс от эпохи
  direction: "in" | "out"; // относительно адреса кошелька
  debt?: TransferDebtRef | null; // активный долг, заведённый по этой транзакции (заполняет роут)
}

// Страница переводов USDT с непрозрачным курсором пагинации: у TRON это
// fingerprint TronGrid, у EVM — номер следующей страницы Etherscan.
export interface UsdtTransfersPage {
  transfers: UsdtTransfer[];
  next: string | null; // курсор следующей страницы; null — переводов больше нет
}

// Ссылка на долг, привязанный к переводу (метка в попапе транзакций).
export interface TransferDebtRef {
  id: number;
  manager_name: string | null;
  service: Service | null;
  deleted: boolean; // долг мягко удалён (в архиве)
}

// Перевод в дневной сводке по всем кошелькам: та же строка + кошелёк, к которому она относится.
export interface WalletTransfer extends UsdtTransfer {
  placement_id: number;
  placement_name: string;
  chain: Chain; // сеть кошелька — для ссылок в обозреватель
  internal_with?: string | null; // название второго нашего кошелька (перевод между своими)
}

// Переводы USDT по всем внешним кошелькам за календарный день (МСК).
export interface DayTransfers {
  date: string; // YYYY-MM-DD по МСК
  transfers: WalletTransfer[]; // все кошельки вперемешку, по времени убыв.
  failed: { id: number; name: string; error: string }[]; // кошельки, по которым запрос упал
  truncated: boolean; // уперлись в потолок страниц — показан не весь день
}

export interface CheckBalancesResult {
  checked: number;
  failed: { id: number; name: string; error: string }[];
  skipped: number; // строки-кошельки без валидного адреса для своей сети
}

// Данные для попапа пополнения газа с биржи. Суммы — в десятичных единицах монеты.
export interface ExchangeGasInfo {
  balance: number; // баланс монеты на спотовом счёте биржи
  fee: number | null; // комиссия сети за вывод, null — неизвестна
  min: number | null; // минимальная сумма вывода, null — неизвестна
}

export interface WithdrawGasResult {
  orderId: string; // id заявки на вывод, созданной биржей
}

// Аренда bandwidth в TronRental: не нужна, на 1 час или на сутки.
export const BANDWIDTH_DURATIONS = ["none", "1h", "1d"] as const;
export type BandwidthDuration = (typeof BANDWIDTH_DURATIONS)[number];

// Котировка аренды энергии (+ bandwidth) в TronRental. Суммы — в десятичных TRX.
export interface EnergyRentalQuote {
  balance: number; // TRX-баланс аккаунта TronRental
  energy: { volume: number; total: number };
  bandwidth: { volume: number; duration: Exclude<BandwidthDuration, "none">; total: number } | null;
  total: number; // энергия + bandwidth
}

export interface EnergyRentResult {
  energyOrderId: number;
  energyPrice: number; // TRX
  bandwidthOrderId: number | null;
  bandwidthPrice: number | null; // TRX
  // Энергия уже куплена, а bandwidth — нет: частичный успех, а не ошибка запроса.
  bandwidthError: string | null;
}

export interface Manager {
  id: number;
  name: string;
  telegram: string | null; // ник телеграм, NULL — не указан
  created_at: string;
  updated_at: string;
}

export interface Debt {
  id: number;
  manager_id: number | null; // FK -> managers; NULL быть не должно (форма требует выбор)
  manager_name: string | null; // подтягивается через LEFT JOIN
  amount: number;
  date: string; // дата долга (YYYY-MM-DD)
  service: Service | null;
  placement_id: number | null;
  placement_name: string | null; // подтягивается через LEFT JOIN
  placement_chain: Chain | null; // сеть источника (для ссылки на транзакцию), NULL — источник неизвестен
  source_text: string | null;
  tx_id: string | null; // хэш ончейн-транзакции, если долг заведён из истории кошелька
  comment: string | null;
  deleted_at: string | null; // мягкое удаление: NULL — активен
  placement_deleted_at: string | null; // источник в архиве (заполняется только в архивной выборке)
  created_at: string;
  updated_at: string;
}

/** Размер страницы архива (свободные средства и долги). */
export const ARCHIVE_PAGE_SIZE = 20;

/** Страница архива: записи текущей страницы + общее число удалённых для пагинации. */
export interface ArchivePage<T> {
  items: T[];
  total: number;
  page: number; // с 1
  page_size: number;
}

// Строка сводки по долгам: группа (менеджер или сервис) с суммой и числом записей.
export interface DebtsSummaryRow {
  name: string | null; // NULL — менеджер/сервис не указан
  amount: number;
  count: number;
}

// Сводка активных долгов за период [from, to] (обе даты включительно).
export interface DebtsSummary {
  from: string; // YYYY-MM-DD
  to: string; // YYYY-MM-DD
  total: number;
  count: number;
  by_manager: DebtsSummaryRow[];
  by_service: DebtsSummaryRow[];
  dates: string[]; // все даты с активными долгами — подсветка в календаре
}

export interface Summary {
  total_funds: number;
  total_placements: number;
  total_debts: number;
  total_native: Record<Chain, number>; // суммарный газ по сетям (информационно, вне сверки)
  diff: number; // (свободные средства + долги) − депо: >0 избыток, <0 недостача
  balanced: boolean;
}

// Итоги депо: общие для снимка и текущего состояния.
export interface DepoTotals {
  total_funds: number;
  total_placements: number;
  total_debts: number;
  total_native: Record<Chain, number>; // суммарный газ по сетям (информационно)
  diff: number; // (свободные средства + долги) − депо
  balanced: boolean;
}

// Содержимое блоков депо — замороженное в снимке или текущее.
export interface DepoBlocks {
  funds: Fund[];
  placements: Placement[];
  debts: Debt[];
}

// Состояние депо целиком: итоги + блоки. Вход сравнения снимков.
export type DepoState = DepoTotals & DepoBlocks;

// Снимок состояния депо: строка списка (итоги без содержимого блоков).
export interface DepoSnapshot extends DepoTotals {
  id: number;
  comment: string | null;
  created_at: string; // UTC-момент создания снимка
}

// Полный снимок: замороженные копии всех блоков на момент создания.
export interface DepoSnapshotDetail extends DepoSnapshot, DepoBlocks {}

// --- Сравнение снимков (diff) ---

// Как показывать значение поля: сумма USDT, газ своей сети, дата или текст.
export type DiffFieldKind = "usdt" | "gas" | "date" | "text";

// Изменение одного поля записи. Значения — уже для показа (текст или число).
export interface FieldChange {
  field: string; // ключ поля записи
  label: string; // подпись поля в интерфейсе
  kind: DiffFieldKind;
  before: string | number | null;
  after: string | number | null;
  delta: number | null; // стало − было для сумм; null — не применимо
  chain: Chain | null; // сеть монеты для kind = 'gas'
}

export interface EntityChange<T> {
  id: number;
  before: T;
  after: T;
  fields: FieldChange[];
}

// Разница одного блока: записи сопоставляются по id.
export interface EntityDiff<T> {
  added: T[]; // есть только в «стало»
  removed: T[]; // есть только в «было» (удалены или в архиве)
  changed: EntityChange<T>[];
  unchanged: number;
}

// Разница двух состояний депо: итоги «было/стало», их дельты и изменения по блокам.
export interface DepoDiff {
  before: DepoTotals;
  after: DepoTotals;
  delta: Omit<DepoTotals, "balanced">; // стало − было
  funds: EntityDiff<Fund>;
  placements: EntityDiff<Placement>;
  debts: EntityDiff<Debt>;
}

// Ответ GET /api/snapshots/[id]/diff: снимок-база против другого снимка или текущего депо.
export interface SnapshotComparison extends DepoDiff {
  base: DepoSnapshot;
  target: DepoSnapshot | null; // null — текущее состояние депо
}

// Снимок суммарного газа одной сети за день. Сумма — в десятичных монетах.
export interface NativeSnapshot {
  date: string; // календарный день по МСК (YYYY-MM-DD)
  amount: number;
}

// Текущие курсы нативных монет: десятичные USDT (≈ USD) за 1 монету;
// null — курс сети недоступен.
export type NativePrices = Record<Chain, number | null>;

// --- Telegram-бот: черновики долгов ---

export const TG_DRAFT_STATUSES = [
  "awaiting_amount",
  "awaiting_manager",
  "awaiting_service",
  "awaiting_confirmation",
  "done",
  "cancelled",
] as const;
export type TgDraftStatus = (typeof TG_DRAFT_STATUSES)[number];

// Черновик долга из пересланного боту сообщения. Диалог с ботом идёт через
// serverless-вебхук, поэтому всё состояние живёт в БД. Суммы — десятичные USDT.
export interface TgDraft {
  id: number;
  chat_id: number;
  status: TgDraftStatus;
  source_text: string | null; // оригинальный текст форварда (-> debts.source_text)
  amount: number | null; // NULL — сумма ещё не распознана
  manager_id: number | null; // FK -> managers, NULL — менеджер не определён
  manager_name: string | null; // кэш имени для сводки
  sender_username: string | null; // ник автора форварда (для сопоставления)
  destination: string | null; // «рапира» и т.п.
  repay_source: string | null; // «кукойн» и т.п.
  service: Service | null;
  comment: string | null; // собранный комментарий (-> debts.comment)
  prompt_message_id: number | null; // id сообщения бота с вопросом/клавиатурой
  confidence: "high" | "low" | null; // уверенность парсера
  created_at: string;
  updated_at: string;
}

// Результат разбора текста заявки (LLM или regex-фолбэк). Суммы — десятичные USDT.
export interface ParsedRequest {
  amount: number | null; // однозначно распознанная сумма
  amount_candidates: number[]; // кандидаты, если чисел несколько
  manager: string | null; // best-effort имя из текста («для Питера») — только подсказка
  destination: string | null; // куда отправить («рапира»)
  repay_source: string | null; // откуда вернут («кукойн»)
  service: Service | null; // только при явном совпадении с SERVICES
  needs_clarification: boolean;
  clarification_field: "amount" | "manager" | null;
  confidence: "high" | "low";
}
