// Role skills and standing guides are written once as templates and rendered for one deployment: `{{name}}` is the
// person the board works for, `{{Name}}` the same at the start of a sentence, `{{id}}` their board id, `{{he}}`
// `{{him}}` `{{his}}` `{{himself}}` (and `{{He}}`) their pronouns, `{{language}}` the reply language, `{{prefix}}`
// what skill names start with, `{{other_tools}}` examples of tools outside the board. `{{singular|plural}}` picks a
// verb form for the pronoun ("{{drops|drop}}"). An unknown field is an error, not left in the text.

export type Pronoun = "he" | "she" | "they";
export interface Person {
  id: string; name: string; Name: string; pronoun: Pronoun; language: string; prefix: string; other_tools: string;
}

export const DEFAULTS: Person = {
  name: "the user", Name: "The user", id: "user", pronoun: "they", language: "the user's language",
  prefix: "", other_tools: "web search, mail, calendar, ...",
};
export const PRONOUNS: Record<Pronoun, [string, string, string, string]> = {
  he: ["he", "him", "his", "himself"],
  she: ["she", "her", "her", "herself"],
  they: ["they", "them", "their", "themselves"],
};

export function render(text: string, values: Partial<Person> = {}): string {
  const v: Record<string, string> = { ...DEFAULTS, ...values };
  const pronoun = v.pronoun as Pronoun;
  const forms = PRONOUNS[pronoun];
  if (!forms) throw new Error(`unknown pronoun: ${pronoun}`);
  const [he, him, his, himself] = forms;
  Object.assign(v, { he, He: he[0].toUpperCase() + he.slice(1), him, his, himself });
  const chosen = text.replace(/\{\{([^{}|\n]+)\|([^{}|\n]+)\}\}/g, (_, one, many) => (pronoun === "they" ? many : one));
  return chosen.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    if (!(key in v)) throw new Error(`unknown template field: ${key}`);
    return v[key];
  });
}
