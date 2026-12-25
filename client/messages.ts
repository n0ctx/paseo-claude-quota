import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import en from "./locales/en.ts";
import zhCN from "./locales/zh-CN.ts";

export const messages = defineTranslations({ resources: { en, "zh-CN": zhCN } });
export const useMessages = () => useTranslation(messages);
