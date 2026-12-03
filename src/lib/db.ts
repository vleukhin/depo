import { createClient, type Client } from "@libsql/client";
import { join } from "node:path";
import { CHAINS, EXCHANGE_ACCOUNTS, EXCHANGES, PLACEMENT_ICONS } from "@/types";

// Клиент libSQL. В проде — Turso (TURSO_DATABASE_URL + TURSO_AUTH_TOKEN),
// в разработке — локальный файл SQLite (file:./data/depo.db).
// Инициализация (схема + миграции) выполняется один раз и мемоизируется:
// храним Promise на globalThis, чтобы dev-HMR не плодил соединения и не гонял миграции.
const globalForDb = globalThis as unknown as { __depoClient?: Promise<Client> };

function resolveUrl(): { url: string; authToken?: string } {
  const url = process.env.TURSO_DATABASE_URL;
  if (url) {
    return { url, authToken: process.env.TURSO_AUTH_TOKEN };
  }
  // Локальный файл: DB_PATH или ./data/depo.db.
  const path = process.env.DB_PATH ?? join(process.cwd(), "data", "depo.db");
  return { url: `file:${path}` };
}

async function createAndInit(): Promise<Client> {
  const { url, authToken } = resolveUrl();
  // intMode "number": суммы в micro-USDT укладываются в безопасный диапазон Number.
  const client = createClient({ url, authToken, intMode: "number" });
  // WAL и busy_timeout — настройки локального файлового SQLite; на Turso (libSQL-сервер)
  // эти PRAGMA запрещены и падают с SQL_PARSE_ERROR. Применяем их только к file:-драйверу.
  if (url.startsWith("file:")) {
    await client.execute("PRAGMA journal_mode = WAL");
    await client.execute("PRAGMA busy_timeout = 5000"); // сериализовать параллельные процессы (напр. воркеры сборки)
  }
  await client.execute("PRAGMA foreign_keys = ON");
  await initSchema(client);
  await migrate(client);
  return client;
}

/** Единая точка доступа к БД: возвращает готовый (инициализированный) клиент. */
export function getClient(): Promise<Client> {
  if (!globalForDb.__depoClient) {
    globalForDb.__depoClient = createAndInit();
  }
  return globalForDb.__depoClient;
}

// Схема идемпотентна (CREATE TABLE IF NOT EXISTS) — покрывает только новые БД.
async function initSchema(db: Client) {
  await db.executeMultiple(SCHEMA);
}

/** Догоняющие миграции для существующих БД (SCHEMA покрывает только новые). */
async function migrate(db: Client) {
  await ensureColumn(db, "placements", "sort_order", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "debts", "sort_order", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "placements", "chain_checked_at", "TEXT", { backfillFromId: false });
  // Сеть записи: всё, что заведено до поддержки BSC/ETH, — это TRON.
  await ensureColumn(
    db,
    "placements",
    "chain",
    `TEXT NOT NULL DEFAULT 'tron' ${CHAIN_CHECK}`,
    { backfillFromId: false },
  );
  // Нативный баланс стал мультисетевым: TRX -> монета своей сети (micro-единицы).
  await renameColumn(db, "placements", "trx_amount", "native_amount");
  await ensureColumn(db, "placements", "native_amount", "INTEGER", { backfillFromId: false });
  await dropColumn(db, "placements", "chain_balance"); // колонка из ранней версии, сумма пишется в amount
  await dropColumn(db, "placements", "place"); // поле «место / платформа» убрано
  // Хранение на бирже: существующие строки — внешние кошельки (kind = 'wallet').
  await ensureColumn(
    db,
    "placements",
    "kind",
    "TEXT NOT NULL DEFAULT 'wallet' CHECK (kind IN ('wallet','exchange'))",
    { backfillFromId: false },
  );
  await ensureColumn(
    db,
    "placements",
    "exchange",
    `TEXT ${EXCHANGE_CHECK}`,
    { backfillFromId: false },
  );
  await ensureColumn(
    db,
    "placements",
    "exchange_account",
    `TEXT ${ACCOUNT_CHECK}`,
    { backfillFromId: false },
  );
  // Иконка записи (выбирается вручную), NULL — без иконки.
  await ensureColumn(
    db,
    "placements",
    "icon",
    `TEXT ${ICON_CHECK}`,
    { backfillFromId: false },
  );
  // Дата долга: существующие строки получают дату создания записи.
  await ensureColumn(db, "debts", "date", "TEXT", { backfillFromId: false });
  await db.execute("UPDATE debts SET date = date(created_at) WHERE date IS NULL");
  // Справочник менеджеров: таблицу managers создаёт SCHEMA (initSchema) до migrate().
  // Колонку manager_id добавляем с column-level FK (SQLite это разрешает при
  // ADD COLUMN, если дефолт колонки NULL) — enforcement одинаков со свежими БД.
  // Гонок нет: инициализация выполняется один раз (промис мемоизирован на globalThis).
  await ensureColumn(db, "debts", "manager_id", "INTEGER REFERENCES managers(id) ON DELETE RESTRICT", {
    backfillFromId: false,
  });
  if ((await columnNames(db, "debts")).has("manager")) {
    // По одному менеджеру на каждое уникальное непустое имя из старых долгов.
    await db.execute(
      "INSERT INTO managers (name) SELECT DISTINCT trim(manager) FROM debts d " +
        "WHERE trim(manager) <> '' AND NOT EXISTS (SELECT 1 FROM managers m WHERE m.name = trim(d.manager))",
    );
    await db.execute(
      "UPDATE debts SET manager_id = (SELECT m.id FROM managers m WHERE m.name = trim(debts.manager)) " +
        "WHERE manager_id IS NULL AND trim(manager) <> ''",
    );
    await dropColumn(db, "debts", "manager"); // старая текстовая колонка больше не нужна
  }
  // Мягкое удаление: NULL — запись активна, иначе UTC-момент удаления.
  await ensureColumn(db, "placements", "deleted_at", "TEXT", { backfillFromId: false });
  await ensureColumn(db, "debts", "deleted_at", "TEXT", { backfillFromId: false });
  // Хэш ончейн-транзакции, если долг заведён из истории кошелька; NULL — вручную.
  await ensureColumn(db, "debts", "tx_id", "TEXT", { backfillFromId: false });
  // Итоги газа в снимках депо: одна колонка TRX -> JSON {сеть: micro-единицы}.
  await ensureColumn(db, "depo_snapshots", "total_native", "TEXT", { backfillFromId: false });
  if ((await columnNames(db, "depo_snapshots")).has("total_trx")) {
    await db.execute(
      `UPDATE depo_snapshots SET total_native = '{"tron":' || total_trx || '}' WHERE total_native IS NULL`,
    );
    await dropColumn(db, "depo_snapshots", "total_trx");
  }
  await db.execute("UPDATE depo_snapshots SET total_native = '{}' WHERE total_native IS NULL");
  // История TRX переезжает в общую таблицу снимков газа. Идемпотентно за счёт
  // PK (date, chain): повторный запуск миграции ничего не перезапишет.
  await db.execute(
    "INSERT OR IGNORE INTO native_snapshots (date, chain, amount) " +
      "SELECT date, 'tron', trx_amount FROM trx_snapshots",
  );
  // Новая сеть в CHAINS (последней — Arbitrum), биржа в EXCHANGES, счёт в
  // EXCHANGE_ACCOUNTS (последними — кошельки Bitfinex) или иконка в PLACEMENT_ICONS
  // (последней — Bitfinex): CHECK по колонке устарел. Идёт последним, когда все
  // колонки placements уже на месте.
  await rebuildIfCheckStale(db, "placements", placementsTable, [
    CHAIN_CHECK,
    EXCHANGE_CHECK,
    ACCOUNT_CHECK,
    ICON_CHECK,
  ]);
  await rebuildIfCheckStale(db, "native_snapshots", nativeSnapshotsTable, [CHAIN_CHECK]);
}

/**
 * Пересобирает таблицу, если в её DDL нет хотя бы одного из актуальных CHECK
 * (`checks` — CHAIN_CHECK / EXCHANGE_CHECK / ACCOUNT_CHECK / ICON_CHECK, собранные из
 * списков в types.ts):
 * ALTER в SQLite констрейнт не меняет, поэтому — рецепт «новая таблица, копия
 * данных, DROP старой, RENAME новой» из документации SQLite. Порядок важен:
 * переименовывать старую таблицу нельзя, иначе SQLite перепишет на её новое имя
 * внешние ключи debts и placement_tags.
 *
 * Копия, DROP и RENAME идут одной транзакцией через client.migrate() — она
 * выключает внешние ключи. Без этого DROP placements сработал бы как удаление
 * всех строк: ON DELETE CASCADE снял бы все теги, ON DELETE SET NULL отвязал бы
 * все долги. Счётчик AUTOINCREMENT переносится, чтобы id жёстко удалённых
 * записей не выдались повторно (снимки депо сопоставляют записи по id).
 */
async function rebuildIfCheckStale(
  db: Client,
  table: string,
  ddl: (name: string) => string,
  checks: string[],
) {
  const master = await db.execute({
    sql: "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    args: [table],
  });
  const current = master.rows[0]?.sql;
  if (typeof current !== "string" || checks.every((c) => current.includes(c))) return;

  const tmp = `${table}__rebuild`;
  // Остаток неудачной прошлой попытки (migrate откатывается целиком, а
  // CREATE ниже выполняется вне его транзакции).
  await db.execute(`DROP TABLE IF EXISTS ${tmp}`);
  await db.execute(ddl(tmp));
  const oldColumns = await columnNames(db, table);
  const columns = [...(await columnNames(db, tmp))].filter((c) => oldColumns.has(c)).join(", ");

  const seq = await db.execute({
    sql: "SELECT seq FROM sqlite_master m JOIN sqlite_sequence s ON s.name = m.name WHERE m.name = ?",
    args: [table],
  });
  const oldSeq = seq.rows[0]?.seq;

  await db.migrate([
    `INSERT INTO ${tmp} (${columns}) SELECT ${columns} FROM ${table}`,
    `DROP TABLE ${table}`,
    `ALTER TABLE ${tmp} RENAME TO ${table}`,
    ...(typeof oldSeq === "number"
      ? [
          {
            sql: "UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = ?",
            args: [oldSeq, table],
          },
          {
            sql:
              "INSERT INTO sqlite_sequence (name, seq) SELECT ?, ? " +
              "WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)",
            args: [table, oldSeq, table],
          },
        ]
      : []),
  ]);
  // Локальный драйвер оставляет внешние ключи выключенными после migrate().
  await db.execute("PRAGMA foreign_keys = ON");
}

async function columnNames(db: Client, table: string): Promise<Set<string>> {
  const rs = await db.execute(`PRAGMA table_info(${table})`);
  return new Set(rs.rows.map((r) => String(r.name)));
}

async function dropColumn(db: Client, table: string, column: string) {
  if ((await columnNames(db, table)).has(column)) {
    await db.execute(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
}

/** Переименование колонки; no-op, если старой нет или новая уже на месте. */
async function renameColumn(db: Client, table: string, from: string, to: string) {
  const columns = await columnNames(db, table);
  if (columns.has(from) && !columns.has(to)) {
    await db.execute(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
  }
}

async function ensureColumn(
  db: Client,
  table: string,
  column: string,
  ddl: string,
  opts: { backfillFromId: boolean } = { backfillFromId: true },
) {
  if (!(await columnNames(db, table)).has(column)) {
    await db.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    if (opts.backfillFromId) {
      // Существующие строки сохраняют порядок по id.
      await db.execute(`UPDATE ${table} SET ${column} = id`);
    }
  }
}

// CHECK-констрейнты колонок chain, exchange, exchange_account и icon собираются из
// CHAINS, EXCHANGES, EXCHANGE_ACCOUNTS и PLACEMENT_ICONS, чтобы списки жили в одном
// месте. Строки сравниваются с текстом схемы в sqlite_master (см. rebuildIfCheckStale),
// поэтому их формат менять нельзя без пересборки таблиц. Пару «биржа — счёт» CHECK
// не проверяет — это делает placementInput.
const sqlList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(",");
const CHAIN_CHECK = `CHECK (chain IN (${sqlList(CHAINS)}))`;
const EXCHANGE_CHECK = `CHECK (exchange IS NULL OR exchange IN (${sqlList(EXCHANGES)}))`;
const ACCOUNT_CHECK = `CHECK (exchange_account IS NULL OR exchange_account IN (${sqlList(EXCHANGE_ACCOUNTS)}))`;
const ICON_CHECK = `CHECK (icon IS NULL OR icon IN (${sqlList(PLACEMENT_ICONS)}))`;

// Таблицы с колонкой chain описаны функциями от имени: та же DDL нужна для
// пересборки под новым именем, когда в CHECK появляется новая сеть.
const placementsTable = (name: string) => `
CREATE TABLE IF NOT EXISTS ${name} (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  amount     INTEGER NOT NULL DEFAULT 0,
  kind       TEXT    NOT NULL DEFAULT 'wallet' CHECK (kind IN ('wallet','exchange')),
  chain      TEXT    NOT NULL DEFAULT 'tron' ${CHAIN_CHECK},
  address    TEXT,
  exchange   TEXT    ${EXCHANGE_CHECK},
  exchange_account TEXT ${ACCOUNT_CHECK},
  icon       TEXT    ${ICON_CHECK},
  comment    TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  chain_checked_at TEXT,
  native_amount INTEGER,
  deleted_at TEXT,
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);`;

const nativeSnapshotsTable = (name: string) => `
CREATE TABLE IF NOT EXISTS ${name} (
  date       TEXT NOT NULL,
  chain      TEXT NOT NULL ${CHAIN_CHECK},
  amount     INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (date, chain)
);`;

// Схема встроена в модуль (а не читается из отдельного .sql-файла), чтобы работать
// в serverless-сборке, где произвольный файл может не попасть в бандл. Суммы — micro-USDT.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS funds (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  amount     INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Журнал изменений состава депо (средств): одна строка на создание, правку или
-- удаление средства. Пишется в одной транзакции с самой правкой (lib/repo.ts).
-- fund_id без FK: средства удаляются жёстко, а история должна пережить удаление.
-- name — название после изменения (у удаления — на момент удаления), prev_name —
-- прежнее название, только если его переименовали. amount — сумма после изменения
-- (у удаления 0), prev_amount — до (у создания NULL). total_after — сумма всех
-- средств сразу после изменения. Суммы — micro-USDT.
CREATE TABLE IF NOT EXISTS fund_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  fund_id     INTEGER NOT NULL,
  action      TEXT    NOT NULL CHECK (action IN ('create','update','delete')),
  name        TEXT    NOT NULL,
  prev_name   TEXT,
  amount      INTEGER NOT NULL,
  prev_amount INTEGER,
  total_after INTEGER NOT NULL,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_fund_history_fund ON fund_history(fund_id);

${placementsTable("placements")}

CREATE TABLE IF NOT EXISTS managers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  telegram   TEXT,
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS debts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id   INTEGER,
  amount       INTEGER NOT NULL DEFAULT 0,
  date         TEXT    NOT NULL DEFAULT (date('now')),
  service      TEXT    CHECK (service IS NULL OR service IN ('Lets','Mate','N-Obmen','Currex')),
  placement_id INTEGER,
  source_text  TEXT,
  tx_id        TEXT,
  comment      TEXT,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  deleted_at   TEXT,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (placement_id) REFERENCES placements(id) ON DELETE SET NULL,
  FOREIGN KEY (manager_id) REFERENCES managers(id) ON DELETE RESTRICT
);

-- Ежедневные снимки суммарного газа по каждой сети. Сумма — micro-единицы
-- монеты (SUN у TRX; у 18-значных BNB/ETH баланс округляется до 6 знаков).
-- date — календарный день по МСК (UTC+3 без перехода на летнее время).
${nativeSnapshotsTable("native_snapshots")}

-- Устарела: единственный источник разовой миграции истории TRX в native_snapshots.
-- Новые снимки сюда не пишутся; таблица остаётся как страховка на старых БД.
CREATE TABLE IF NOT EXISTS trx_snapshots (
  date       TEXT PRIMARY KEY,
  trx_amount INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Снимки состояния депо: замороженная копия всех блоков (средства, свободные средства,
-- долги) на момент нажатия кнопки. Итоги — micro-USDT, total_native — JSON
-- {сеть: micro-единицы монеты}, data — JSON с доменными объектами
-- (десятичные суммы, как отдаёт API).
CREATE TABLE IF NOT EXISTS depo_snapshots (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  comment          TEXT,
  total_funds      INTEGER NOT NULL,
  total_placements INTEGER NOT NULL,
  total_debts      INTEGER NOT NULL,
  total_native     TEXT    NOT NULL DEFAULT '{}',
  data             TEXT    NOT NULL,
  created_at       TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Дедупликация обновлений Telegram: вебхук может доставить один update повторно.
CREATE TABLE IF NOT EXISTS tg_updates (
  update_id  INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Черновики долгов из Telegram-бота: состояние диалога между вызовами вебхука
-- (serverless не хранит память между запросами). Суммы — micro-USDT.
CREATE TABLE IF NOT EXISTS tg_drafts (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id           INTEGER NOT NULL,
  status            TEXT    NOT NULL CHECK (status IN
    ('awaiting_amount','awaiting_manager','awaiting_service','awaiting_confirmation','done','cancelled')),
  source_text       TEXT,
  amount            INTEGER,
  manager_id        INTEGER,
  manager_name      TEXT,
  sender_username   TEXT,
  destination       TEXT,
  repay_source      TEXT,
  service           TEXT    CHECK (service IS NULL OR service IN ('Lets','Mate','N-Obmen','Currex')),
  comment           TEXT,
  prompt_message_id INTEGER,
  confidence        TEXT    CHECK (confidence IS NULL OR confidence IN ('high','low')),
  created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT    NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (manager_id) REFERENCES managers(id) ON DELETE SET NULL
);

-- Теги для записей «свободных средств»: название + цвет из фиксированной палитры
-- (список должен совпадать с TAG_COLORS в src/types.ts).
CREATE TABLE IF NOT EXISTS tags (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  color      TEXT    NOT NULL DEFAULT 'violet' CHECK (color IN
    ('violet','indigo','blue','teal','green','amber','orange','red','pink','slate')),
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Связь многие-ко-многим. CASCADE с обеих сторон: удаление тега снимает его со всех
-- записей, а жёсткое удаление записи (в приложении используется мягкое) не оставляет
-- висячих связей.
CREATE TABLE IF NOT EXISTS placement_tags (
  placement_id INTEGER NOT NULL,
  tag_id       INTEGER NOT NULL,
  PRIMARY KEY (placement_id, tag_id),
  FOREIGN KEY (placement_id) REFERENCES placements(id) ON DELETE CASCADE,
  FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
);

-- Обратный поиск «записи по тегу»: PK покрывает только порядок (placement_id, tag_id).
CREATE INDEX IF NOT EXISTS idx_placement_tags_tag ON placement_tags(tag_id);
`;
