import { z } from "zod";
import { CHAIN_META, isChainAddress } from "@/lib/chains";
import {
  ACCOUNTS_BY_EXCHANGE,
  BANDWIDTH_DURATIONS,
  CHAINS,
  EXCHANGE_ACCOUNTS,
  EXCHANGES,
  PLACEMENT_ICONS,
  SERVICES,
  TAG_COLORS,
} from "@/types";

// Суммы приходят с клиента в десятичных USDT (валидное число; форма шлёт number).
const amount = z
  .number({ message: "Укажите сумму" })
  .min(0, "Сумма не может быть отрицательной");

const optionalText = z
  .string()
  .trim()
  .max(2000)
  .optional()
  .nullable()
  .transform((v) => (v ? v : null));

export const fundInput = z.object({
  name: z.string().trim().min(1, "Укажите название").max(200),
  amount,
});

export const managerInput = z.object({
  name: z.string().trim().min(1, "Укажите имя").max(200),
  telegram: optionalText,
});

export const tagInput = z.object({
  name: z.string().trim().min(1, "Укажите название").max(50),
  color: z.enum(TAG_COLORS, { message: "Некорректный цвет" }).default("violet"),
});

export const placementInput = z
  .object({
    name: z.string().trim().min(1, "Укажите название").max(200),
    amount,
    kind: z
      .enum(["wallet", "exchange"], { message: "Некорректный тип хранения" })
      .default("wallet"),
    // Сеть: для кошелька задаёт формат адреса и источник баланса,
    // для биржи — какую нативную монету («газ») показывать и выводить.
    chain: z.enum(CHAINS, { message: "Некорректная сеть" }).default("tron"),
    address: optionalText,
    exchange: z
      .enum(EXCHANGES, { message: "Некорректная биржа" })
      .nullish()
      .transform((v) => v ?? null),
    exchange_account: z
      .enum(EXCHANGE_ACCOUNTS, { message: "Некорректный тип счёта" })
      .nullish()
      .transform((v) => v ?? null),
    icon: z
      .enum(PLACEMENT_ICONS, { message: "Некорректная иконка" })
      .nullish()
      .transform((v) => v ?? null),
    comment: optionalText,
    // Теги записи. Поле живёт внутри z.object(): схема заканчивается
    // .superRefine().transform(), то есть .extend() к ней уже неприменим.
    tag_ids: z.array(z.number().int().positive()).default([]),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "exchange") {
      if (!v.exchange) {
        ctx.addIssue({ code: "custom", path: ["exchange"], message: "Выберите биржу" });
      }
      if (!v.exchange_account) {
        ctx.addIssue({ code: "custom", path: ["exchange_account"], message: "Выберите тип счёта" });
      } else if (v.exchange && !ACCOUNTS_BY_EXCHANGE[v.exchange].includes(v.exchange_account)) {
        // Иначе проверка балансов не найдёт такого счёта на бирже.
        ctx.addIssue({
          code: "custom",
          path: ["exchange_account"],
          message: `У ${v.exchange} нет такого счёта`,
        });
      }
    }
    // Адрес необязателен, но заполненный обязан подходить выбранной сети:
    // иначе строка молча выпадет из проверки балансов.
    if (v.kind === "wallet" && v.address && !isChainAddress(v.chain, v.address)) {
      ctx.addIssue({
        code: "custom",
        path: ["address"],
        message: `Некорректный адрес для сети ${CHAIN_META[v.chain].label}`,
      });
    }
  })
  // Поля неактивной ветки обнуляются, чтобы в БД не оседали противоречивые значения.
  .transform((v) =>
    v.kind === "exchange"
      ? { ...v, address: null }
      : { ...v, exchange: null, exchange_account: null },
  );

export const debtInput = z.object({
  manager_id: z.number({ message: "Выберите менеджера" }).int().positive("Выберите менеджера"),
  amount,
  date: z.iso
    .date({ message: "Некорректная дата" })
    .default(() => new Date().toISOString().slice(0, 10)),
  service: z
    .enum(SERVICES)
    .nullish()
    .transform((v) => v ?? null),
  placement_id: z
    .number()
    .int()
    .positive()
    .nullish()
    .transform((v) => v ?? null),
  source_text: optionalText,
  tx_id: optionalText,
  comment: optionalText,
});

// Снимок состояния депо: с клиента приходит только необязательный комментарий.
export const snapshotInput = z.object({
  comment: optionalText,
});

export const reorderInput = z.object({
  ids: z.array(z.number().int().positive()).min(1),
});

// Ввод для вывода газа с биржи на адрес кошелька. Адрес получателя и сеть сервер
// берёт из сохранённой записи по placementId — клиент шлёт только его id. Счёт-
// источник фиксирован (spot), поэтому в схему не выносится.
export const gasWithdrawInput = z.object({
  placementId: z.number({ message: "Некорректная запись" }).int().positive(),
  exchange: z.enum(EXCHANGES, { message: "Некорректная биржа" }),
  amount: z.number({ message: "Укажите сумму" }).positive("Сумма должна быть больше нуля"),
});

// Параметры аренды энергии в TronRental: объём считается сервером из числа
// переводов USDT (65 000 / 131 000 энергии и 350 bandwidth на перевод). Потолок
// переводов — из лимита TronRental в 5 000 000 энергии на заказ (÷ 131 000).
export const energyRentParams = z.object({
  transfers: z
    .number({ message: "Укажите число переводов" })
    .int("Число переводов — целое")
    .min(1, "Минимум 1 перевод")
    .max(30, "Максимум 30 переводов"),
  newRecipient: z.boolean(),
  bandwidth: z.enum(BANDWIDTH_DURATIONS, { message: "Некорректный срок bandwidth" }),
});

// Ввод для аренды: адрес — только из сохранённой записи по placementId.
export const energyRentInput = energyRentParams.extend({
  placementId: z.number({ message: "Некорректная запись" }).int().positive(),
});

// Результат разбора заявки на долг из Telegram (LLM возвращает JSON по этой схеме;
// regex-фолбэк собирает тот же контракт). Суммы — десятичные USDT.
export const parsedRequest = z.object({
  amount: z.number().min(0).nullable(),
  amount_candidates: z.array(z.number().min(0)),
  manager: z.string().trim().max(200).nullable(),
  destination: z.string().trim().max(200).nullable(),
  repay_source: z.string().trim().max(200).nullable(),
  service: z.enum(SERVICES).nullable(),
  needs_clarification: z.boolean(),
  clarification_field: z.enum(["amount", "manager"]).nullable(),
  confidence: z.enum(["high", "low"]),
});

export type FundInput = z.infer<typeof fundInput>;
export type ManagerInput = z.infer<typeof managerInput>;
export type TagInput = z.infer<typeof tagInput>;
export type PlacementInput = z.infer<typeof placementInput>;
export type DebtInput = z.infer<typeof debtInput>;
export type SnapshotInput = z.infer<typeof snapshotInput>;
export type GasWithdrawInput = z.infer<typeof gasWithdrawInput>;
export type EnergyRentParams = z.infer<typeof energyRentParams>;
export type EnergyRentInput = z.infer<typeof energyRentInput>;
export type ParsedRequestOutput = z.infer<typeof parsedRequest>;

// input-типы для react-hook-form (до zod-трансформаций).
export type FundFormValues = z.input<typeof fundInput>;
export type ManagerFormValues = z.input<typeof managerInput>;
export type TagFormValues = z.input<typeof tagInput>;
export type PlacementFormValues = z.input<typeof placementInput>;
