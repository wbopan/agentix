// Only deployment fields belong in prompts. A profile's display name and pronoun stay out of this table.
const defaults = {
  id: "user", language: "the user's language",
  prefix: "", other_tools: "web search, mail, calendar, ...",
};
export type TemplateFields = Partial<typeof defaults>;

export function render(text: string, values: TemplateFields = {}): string {
  return text.replace(/\{\{([^{}\n]+)\}\}/g, (_, key: string) => {
    if (!Object.hasOwn(defaults, key)) throw new Error(`unknown template field: ${key}`);
    const field = key as keyof typeof defaults;
    return values[field] ?? defaults[field];
  });
}
