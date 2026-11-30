import { z } from "zod";
import {
  MAX_CONCEPT_ALIASES,
  MAX_CONCEPT_ALIAS_LENGTH,
  MAX_CONCEPT_DEFINITION_LENGTH,
  MAX_CONCEPT_TERM_LENGTH,
} from "@/lib/concepts";

export const conceptIdSchema = z
  .string()
  .trim()
  .min(1, "缺少概念标识。")
  .max(120);
export const conceptFolderIdSchema = z
  .string()
  .trim()
  .min(1, "缺少文件夹标识。")
  .max(120);
export const conceptTermSchema = z
  .string()
  .trim()
  .min(1, "请输入概念名称。")
  .max(MAX_CONCEPT_TERM_LENGTH, `概念名称最多 ${MAX_CONCEPT_TERM_LENGTH} 字。`);
export const conceptDefinitionSchema = z
  .string()
  .trim()
  .min(1, "请输入概念释义。")
  .max(
    MAX_CONCEPT_DEFINITION_LENGTH,
    `概念释义最多 ${MAX_CONCEPT_DEFINITION_LENGTH} 字。`,
  );
export const conceptAliasesSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1, "别名不能为空。")
      .max(
        MAX_CONCEPT_ALIAS_LENGTH,
        `单个别名最多 ${MAX_CONCEPT_ALIAS_LENGTH} 字。`,
      ),
  )
  .max(MAX_CONCEPT_ALIASES, `最多添加 ${MAX_CONCEPT_ALIASES} 个别名。`);
