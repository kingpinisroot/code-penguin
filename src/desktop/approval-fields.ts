import type { ButtonFn, ElFn, IconFn } from "./renderer-types.js";

// The inputs of approval cards that ask for answers: questions, secrets and MCP forms.

export interface Question {
  id: string;
  question?: string;
  header?: string;
  isSecret?: boolean;
  isOther?: boolean;
  multiSelect?: boolean;
  options?: { label: string; description?: string }[] | null;
}
/** Reads the current answer. Called only at submission. */
export type ReadField = () => unknown;

interface SchemaOption { value: unknown; name: string }
/** The part of an MCP elicitation schema the form supports. */
export interface SchemaField {
  type?: string;
  title?: string;
  description?: string;
  format?: string;
  default?: unknown;
  enum?: unknown[];
  enumNames?: string[];
  oneOf?: { const: unknown; title?: string }[];
  anyOf?: { const: unknown; title?: string }[];
  items?: SchemaField;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

export function createApprovalFields({ el, button, icon }: { el: ElFn; button: ButtonFn; icon: IconFn }) {
  function setSecretVisibility(field: Element, visible: boolean) {
    const input = field.querySelector("input")!;
    const toggle = field.querySelector("button")!;
    input.type = visible ? "text" : "password";
    toggle.setAttribute("aria-label", visible ? "Hide value" : "Show value");
    toggle.replaceChildren(icon(visible ? "eye-off" : "eye"));
  }

  // Read values only at submission. Secret answers never enter the draft or transcript.
  function questionField(panel: HTMLElement, question: Question): ReadField {
    const label = el("label", question.question || question.header || question.id);
    const input = el("input");
    input.type = question.isSecret ? "password" : "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.required = true;
    const options = question.options ?? [];
    if (options.length && !question.isSecret) {
      const group = el("fieldset", undefined, "question-options");
      group.append(el("legend", label.textContent!));
      const name = crypto.randomUUID();
      const choices = options.map(option => {
        const row = el("label");
        const choice = el("input");
        choice.type = question.multiSelect ? "checkbox" : "radio";
        choice.name = name;
        choice.value = option.label;
        const copy = el("span", option.label);
        if (option.description) copy.append(el("small", option.description, "muted"));
        row.append(choice, copy);
        group.append(row);
        return choice;
      });
      const other = question.isOther || question.multiSelect !== undefined;
      input.placeholder = "Other";
      input.ariaLabel = "Other";
      if (other) group.append(input);
      const answers = () => [...choices.filter(item => item.checked).map(item => item.value),
        ...(input.value.trim() ? [input.value.trim()] : [])];
      function validate() {
        input.required = false;
        choices[0].setCustomValidity(answers().length ? "" : "Choose an answer.");
      }
      for (const choice of choices) choice.onchange = () => {
        if (!question.multiSelect) input.value = "";
        validate();
      };
      input.oninput = () => {
        if (!question.multiSelect && input.value.trim()) for (const choice of choices) choice.checked = false;
        validate();
      };
      validate();
      panel.append(group);
      return answers;
    }
    if (question.isSecret) {
      const field = el("div", undefined, "secret-field");
      input.id = "secret-" + crypto.randomUUID();
      label.htmlFor = input.id;
      const toggle = button("", () => {
        const { selectionStart, selectionEnd, selectionDirection } = input;
        setSecretVisibility(field, input.type === "password");
        input.focus({ preventScroll: true });
        input.setSelectionRange(selectionStart, selectionEnd, selectionDirection!);
      }, "secret-toggle");
      // A form can ask for several secrets, so each eye names its own.
      label.id = input.id + "-label";
      toggle.setAttribute("aria-describedby", label.id);
      field.append(input, toggle);
      setSecretVisibility(field, false);
      panel.append(label, field);
    } else {
      label.append(input);
      panel.append(label);
    }
    return () => [input.value];
  }

  function schemaField(panel: HTMLElement, key: string, field: SchemaField, required: boolean): ReadField {
    const label = el("label", (field.title || key) + (required ? " *" : ""));
    if (field.description) label.append(el("small", field.description));
    const multiple = field.type === "array";
    const schema = multiple ? field.items : field;
    const options: SchemaOption[] | null = schema?.enum?.map((value, i) => ({ value, name: schema!.enumNames?.[i] ?? String(value) }))
      ?? (schema?.oneOf ?? schema?.anyOf)?.map((item) => ({ value: item.const, name: item.title ?? String(item.const) }))
      ?? (field.type === "boolean" ? [{ value: true, name: "Yes" }, { value: false, name: "No" }] : null);
    const control = el(options ? "select" : "input");
    control.required = required;
    label.append(control);
    panel.append(label);
    if (options) {
      (control as HTMLSelectElement).multiple = multiple;
      if (!multiple) (control as HTMLSelectElement).add(new Option("Choose a value", ""));
      for (const [index, option] of options.entries()) {
        const selected = multiple ? Array.isArray(field.default) && field.default.includes(option.value) : field.default === option.value;
        (control as HTMLSelectElement).add(new Option(option.name, String(index), false, Boolean(selected)));
      }
      const values = () => Array.from((control as HTMLSelectElement).selectedOptions, ({ value }) => value === "" ? undefined : options[Number(value)]?.value);
      if (multiple) control.onchange = () => {
        const count = values().length;
        control.setCustomValidity((count && count < field.minItems!) || count > field.maxItems! ? "Check the number of choices." : "");
      };
      if (multiple) (control.onchange as () => void)();
      return () => {
        const selected = values();
        return multiple ? selected.length ? selected : undefined : selected[0];
      };
    }
    if (field.type === "number" || field.type === "integer") {
      (control as HTMLInputElement).type = "number";
      (control as HTMLInputElement).step = field.type === "integer" ? "1" : "any";
      if (field.minimum !== undefined) (control as HTMLInputElement).min = String(field.minimum);
      if (field.maximum !== undefined) (control as HTMLInputElement).max = String(field.maximum);
    } else if (field.type === "string") {
      (control as HTMLInputElement).type = field.format === "email" ? "email" : field.format === "uri" ? "url" : field.format === "date" ? "date" : "text";
      if (Number.isInteger(field.minLength) && field.minLength! >= 0) (control as HTMLInputElement).minLength = field.minLength!;
      if (Number.isInteger(field.maxLength) && field.maxLength! >= 0) (control as HTMLInputElement).maxLength = field.maxLength!;
    } else throw new Error("Unsupported field: " + key);
    control.value = (field.default ?? "") as string;
    return () => control.value === "" ? undefined : control.type === "number" ? (control as HTMLInputElement).valueAsNumber : control.value;
  }

  return { setSecretVisibility, questionField, schemaField };
}
