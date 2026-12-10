import type {
  AcpCreateElicitationParams,
  AcpCreateElicitationResult,
  AcpElicitationEnumOption,
  AcpElicitationPropertySchema,
  AcpElicitationValue,
} from "./types.ts"

export type ElicitationOption = {
  description?: string
  label: string
  preview?: string
  value: string
}

export type ElicitationQuestionKind = "boolean" | "multi" | "number" | "single" | "text"

export type ElicitationQuestion = {
  defaultValue?: AcpElicitationValue
  description?: string
  header?: string
  integer?: boolean
  key: string
  kind: ElicitationQuestionKind
  max?: number
  maxLength?: number
  min?: number
  minLength?: number
  options?: ElicitationOption[]
  otherDescription?: string
  otherKey?: string
  otherTitle?: string
  pattern?: string
  prompt: string
  required: boolean
}

export type ParsedElicitationForm = {
  message: string
  mode: "form" | "url"
  questions: ElicitationQuestion[]
  title?: string
  url?: string
}

export type ElicitationAnswerDraft = {
  boolValue?: boolean
  multiValues: string[]
  otherText: string
  singleValue?: string
  textValue: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && Boolean(value) && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return undefined
}

function cleanOptional(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function extractOptionPreview(opt: AcpElicitationEnumOption): string | undefined {
  const meta = asRecord(opt._meta)
  if (!meta) return undefined
  const claudeOpt = asRecord(meta["_claude/askUserQuestionOption"])
  if (claudeOpt && typeof claudeOpt.preview === "string" && claudeOpt.preview.trim()) {
    return claudeOpt.preview
  }
  if (typeof meta.preview === "string" && meta.preview.trim()) {
    return meta.preview
  }
  return undefined
}

function extractEnumOptions(
  oneOf?: AcpElicitationEnumOption[] | null,
  enumValues?: string[] | null
): ElicitationOption[] | undefined {
  if (Array.isArray(oneOf) && oneOf.length > 0) {
    return oneOf.map((opt) => {
      const description = cleanOptional(opt.description)
      const preview = extractOptionPreview(opt)
      return {
        ...(description ? { description } : {}),
        label: cleanOptional(opt.title) ?? opt.const,
        ...(preview ? { preview } : {}),
        value: opt.const,
      }
    })
  }
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    return enumValues.map((value) => ({
      label: value,
      value,
    }))
  }
  return undefined
}

function isPlainStringField(schema: AcpElicitationPropertySchema): boolean {
  if (schema.type !== "string") return false
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) return false
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return false
  return true
}

function isCustomAnswerCompanion(
  primaryKey: string,
  candidateKey: string,
  candidateSchema: AcpElicitationPropertySchema
): boolean {
  if (!isPlainStringField(candidateSchema)) return false
  if (candidateKey === `${primaryKey}_other` || candidateKey === `${primaryKey}_custom`) {
    return true
  }
  const meta = asRecord(candidateSchema._meta)
  if (!meta) return false
  for (const val of Object.values(meta)) {
    const rec = asRecord(val)
    if (rec?.isCustomAnswer === true && rec.questionId === primaryKey) return true
    const air = asRecord(asRecord(rec?.air)?.customAnswer)
    if (air?.isCustomAnswer === true && air.questionId === primaryKey) return true
  }
  return false
}

function isGenericMessage(message: string): boolean {
  const lower = message.trim().toLowerCase()
  return (
    lower.length === 0 ||
    /^the agent has (\d+|a) questions?\.?$/i.test(lower) ||
    lower === "please answer the following questions." ||
    lower === "please answer the following question."
  )
}

function makeHeaderLabel(raw: string): string {
  const oneLine = raw.replace(/\s+/g, " ").trim()
  if (oneLine.length <= 18) return oneLine
  return `${oneLine.slice(0, 17)}…`
}

/**
 * Parse an ACP `elicitation/create` request into structured questions.
 * Automatically folds companion `*_other` / `*_custom` free-text fields into
 * their parent single/multi-select question so both `agy` (`ask_question`) and
 * `claude` (`AskUserQuestion`) present a clean unified question flow.
 */
export function parseElicitationForm(req: AcpCreateElicitationParams): ParsedElicitationForm {
  const message = cleanOptional(req.message) ?? "Input requested"
  if (req.mode === "url") {
    return {
      message,
      mode: "url",
      questions: [],
      url: cleanOptional(req.url),
    }
  }

  const schema = req.requestedSchema
  const props = schema?.properties ?? {}
  const entries = Object.entries(props)
  const requiredSet = new Set(schema?.required)

  const consumed = new Set<string>()
  const primaryEntries: {
    companion?: [string, AcpElicitationPropertySchema]
    key: string
    kind: ElicitationQuestionKind
    options?: ElicitationOption[]
    schema: AcpElicitationPropertySchema
  }[] = []

  for (let i = 0; i < entries.length; i++) {
    const [key, prop] = entries[i]
    if (consumed.has(key)) continue

    const singleOptions =
      prop.type === "string" ? extractEnumOptions(prop.oneOf, prop.enum) : undefined
    const multiOptions =
      prop.type === "array" ? extractEnumOptions(prop.items?.anyOf, prop.items?.enum) : undefined

    let kind: ElicitationQuestionKind
    let options: ElicitationOption[] | undefined
    if (singleOptions) {
      kind = "single"
      options = singleOptions
    } else if (multiOptions) {
      kind = "multi"
      options = multiOptions
    } else if (prop.type === "boolean") {
      kind = "boolean"
    } else if (prop.type === "number" || prop.type === "integer") {
      kind = "number"
    } else {
      kind = "text"
    }

    let companion: [string, AcpElicitationPropertySchema] | undefined
    if (kind === "single" || kind === "multi") {
      for (let j = i + 1; j < entries.length; j++) {
        const [candKey, candSchema] = entries[j]
        if (consumed.has(candKey)) continue
        if (isCustomAnswerCompanion(key, candKey, candSchema)) {
          companion = [candKey, candSchema]
          consumed.add(candKey)
          break
        }
      }
    }

    primaryEntries.push({ companion, key, kind, options, schema: prop })
  }

  const isSingleQuestion = primaryEntries.length === 1
  const questions: ElicitationQuestion[] = []
  for (const { companion, key, kind, options, schema: prop } of primaryEntries) {
    const propTitle = cleanOptional(prop.title)
    const propDesc = cleanOptional(prop.description)

    let header: string | undefined
    let prompt: string
    let description: string | undefined

    if (isSingleQuestion && !isGenericMessage(message)) {
      // e.g. claude-agent-acp single question puts the question text in `message`
      // and an optional short chip label in `prop.title`.
      if (propTitle && propTitle !== message) {
        header = makeHeaderLabel(propTitle)
      }
      prompt = propDesc ?? message
      if (propTitle && propTitle === message) {
        description = propDesc
      }
    } else if (propTitle && propDesc) {
      // e.g. claude-agent-acp multi-question puts short header in `title` and question in `description`.
      if (propTitle.length <= 24 && propDesc.length > propTitle.length) {
        header = makeHeaderLabel(propTitle)
        prompt = propDesc
      } else {
        header = makeHeaderLabel(propTitle)
        prompt = propTitle
        description = propDesc
      }
    } else if (propTitle) {
      header = makeHeaderLabel(propTitle)
      prompt = propTitle
    } else if (propDesc) {
      header = makeHeaderLabel(propDesc)
      prompt = propDesc
    } else {
      header = makeHeaderLabel(key)
      prompt = key
    }

    const question: ElicitationQuestion = {
      key,
      kind,
      prompt,
      required: requiredSet.has(key),
    }
    const defaultValue = prop.default === null ? undefined : prop.default
    if (defaultValue !== undefined) question.defaultValue = defaultValue
    if (description) question.description = description
    if (header) question.header = header
    if (prop.type === "integer") question.integer = true
    if (typeof prop.maximum === "number") question.max = prop.maximum
    if (typeof prop.maxLength === "number") question.maxLength = prop.maxLength
    if (typeof prop.minimum === "number") question.min = prop.minimum
    if (typeof prop.minLength === "number") question.minLength = prop.minLength
    if (options) question.options = options
    if (companion) {
      const otherDesc = cleanOptional(companion[1].description)
      if (otherDesc) question.otherDescription = otherDesc
      question.otherKey = companion[0]
      question.otherTitle = cleanOptional(companion[1].title) ?? "Other"
    }
    const pattern = cleanOptional(prop.pattern)
    if (pattern) question.pattern = pattern
    questions.push(question)
  }

  return {
    message,
    mode: "form",
    questions,
    title: cleanOptional(schema?.title),
  }
}

export function createInitialDrafts(
  questions: readonly ElicitationQuestion[]
): ElicitationAnswerDraft[] {
  return questions.map((q) => {
    if (q.kind === "single") {
      return {
        multiValues: [],
        otherText: "",
        singleValue: typeof q.defaultValue === "string" ? q.defaultValue : undefined,
        textValue: "",
      }
    }
    if (q.kind === "multi") {
      return {
        multiValues: Array.isArray(q.defaultValue)
          ? q.defaultValue.filter((v): v is string => typeof v === "string")
          : [],
        otherText: "",
        textValue: "",
      }
    }
    if (q.kind === "boolean") {
      return {
        boolValue: typeof q.defaultValue === "boolean" ? q.defaultValue : undefined,
        multiValues: [],
        otherText: "",
        textValue: "",
      }
    }
    if (q.kind === "number") {
      return {
        multiValues: [],
        otherText: "",
        textValue: typeof q.defaultValue === "number" ? String(q.defaultValue) : "",
      }
    }
    return {
      multiValues: [],
      otherText: "",
      textValue: typeof q.defaultValue === "string" ? q.defaultValue : "",
    }
  })
}

export function isQuestionAnswered(q: ElicitationQuestion, draft: ElicitationAnswerDraft): boolean {
  switch (q.kind) {
    case "single": {
      return Boolean(draft.singleValue) || draft.otherText.trim().length > 0
    }
    case "multi": {
      return draft.multiValues.length > 0 || draft.otherText.trim().length > 0
    }
    case "boolean": {
      return typeof draft.boolValue === "boolean"
    }
    case "number":
    case "text": {
      return draft.textValue.trim().length > 0
    }
  }
}

export function validateQuestionDraft(
  q: ElicitationQuestion,
  draft: ElicitationAnswerDraft
): string | undefined {
  if (q.kind === "number") {
    const raw = draft.textValue.trim()
    if (!raw) return q.required ? "This field is required." : undefined
    const num = Number(raw)
    if (!Number.isFinite(num)) return "Enter a valid number."
    if (q.integer && !Number.isInteger(num)) return "Enter a whole integer."
    if (q.min !== undefined && num < q.min) return `Must be at least ${q.min}.`
    if (q.max !== undefined && num > q.max) return `Must be at most ${q.max}.`
    return undefined
  }

  if (q.kind === "text") {
    const raw = draft.textValue
    if (raw.length === 0) return q.required ? "This field is required." : undefined
    if (q.minLength !== undefined && raw.length < q.minLength) {
      return `Must be at least ${q.minLength} characters.`
    }
    if (q.maxLength !== undefined && raw.length > q.maxLength) {
      return `Must be at most ${q.maxLength} characters.`
    }
    if (q.pattern) {
      try {
        if (!new RegExp(q.pattern).test(raw)) return `Must match pattern ${q.pattern}.`
      } catch {}
    }
    return undefined
  }

  if (q.required && !isQuestionAnswered(q, draft)) {
    return "This field is required."
  }
  return undefined
}

export function buildElicitationContent(
  questions: readonly ElicitationQuestion[],
  drafts: readonly ElicitationAnswerDraft[]
): Record<string, AcpElicitationValue> {
  const content: Record<string, AcpElicitationValue> = {}

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]
    const draft = drafts.at(i)
    if (!draft) continue

    switch (q.kind) {
      case "single": {
        const other = draft.otherText.trim()
        if (draft.singleValue !== undefined) {
          content[q.key] = draft.singleValue
        }
        if (q.otherKey && other.length > 0) {
          content[q.otherKey] = other
        }
        break
      }
      case "multi": {
        const other = draft.otherText.trim()
        if (draft.multiValues.length > 0) {
          content[q.key] = [...draft.multiValues]
        }
        if (q.otherKey && other.length > 0) {
          content[q.otherKey] = other
        }
        break
      }
      case "boolean": {
        if (typeof draft.boolValue === "boolean") {
          content[q.key] = draft.boolValue
        }
        break
      }
      case "number": {
        const raw = draft.textValue.trim()
        if (raw.length > 0) {
          const num = Number(raw)
          if (Number.isFinite(num)) {
            content[q.key] = q.integer ? Math.trunc(num) : num
          }
        }
        break
      }
      case "text": {
        if (draft.textValue.length > 0) {
          content[q.key] = draft.textValue
        }
        break
      }
    }
  }

  return content
}

export function formatDraftAnswer(q: ElicitationQuestion, draft: ElicitationAnswerDraft): string {
  switch (q.kind) {
    case "single": {
      const parts: string[] = []
      if (draft.singleValue !== undefined) {
        const label =
          q.options?.find((o) => o.value === draft.singleValue)?.label ?? draft.singleValue
        parts.push(label)
      }
      if (draft.otherText.trim()) parts.push(draft.otherText.trim())
      return parts.join(" — ")
    }
    case "multi": {
      const parts = draft.multiValues.map(
        (val) => q.options?.find((o) => o.value === val)?.label ?? val
      )
      if (draft.otherText.trim()) parts.push(draft.otherText.trim())
      return parts.join(", ")
    }
    case "boolean": {
      if (draft.boolValue === true) return "Yes"
      if (draft.boolValue === false) return "No"
      return ""
    }
    case "number":
    case "text": {
      return draft.textValue.trim()
    }
  }
}

/**
 * Format a compact human-readable summary of an elicitation response for
 * Zaly's tool call transcript (used when ACP servers omit `rawOutput` on
 * completed `ask_question` tool updates).
 */
export function formatElicitationSummary(
  req: AcpCreateElicitationParams,
  result: AcpCreateElicitationResult
): string {
  if (result.action === "cancel") return "Cancelled"
  if (result.action === "decline") return "Skipped"

  const form = parseElicitationForm(req)
  if (form.mode === "url") return "Accepted"

  const content = result.content ?? {}
  if (form.questions.length === 0) return "Accepted"

  const lines: string[] = []
  for (const q of form.questions) {
    const val = content[q.key]
    const otherRaw = q.otherKey ? content[q.otherKey] : undefined
    const other = typeof otherRaw === "string" ? otherRaw.trim() : ""

    let answerText = ""
    if (q.kind === "single") {
      const parts: string[] = []
      if (typeof val === "string" && val.length > 0) {
        const label = q.options?.find((o) => o.value === val)?.label ?? val
        parts.push(label)
      }
      if (other) parts.push(other)
      answerText = parts.join(" — ")
    } else if (q.kind === "multi") {
      let values: string[] = []
      if (Array.isArray(val)) values = val
      else if (typeof val === "string") values = [val]
      const parts = values
        .filter((v) => v.length > 0)
        .map((v) => q.options?.find((o) => o.value === v)?.label ?? v)
      if (other) parts.push(other)
      answerText = parts.join(", ")
    } else if (q.kind === "boolean") {
      if (val === true) answerText = "Yes"
      else if (val === false) answerText = "No"
    } else if (typeof val === "number") {
      answerText = String(val)
    } else if (typeof val === "string") {
      answerText = val.trim()
    }

    const label = q.prompt
    lines.push(`${label}: ${answerText || "(skipped)"}`)
  }

  return lines.join("\n")
}
