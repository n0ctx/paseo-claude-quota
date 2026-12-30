import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import en from "../shared/locales/en.ts";
import zhCN from "../shared/locales/zh-CN.ts";

export const messages = defineTranslations({ resources: { en, "zh-CN": zhCN } });
export const useMessages = () => useTranslation(messages);
