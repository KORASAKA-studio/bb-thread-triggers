export type Variables = Record<string, string>;
export function render(template: string, vars: Variables) {
  return template.replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (_, key: string) => Object.hasOwn(vars, key) ? vars[key] : "");
}
export function renderPrompt(template: string, vars: Variables) {
  const body = render(template, vars);
  if (/\{\{\s*(changedFiles|outputTail)\s*\}\}/.test(template)) return body;
  const paths = vars.changedFiles.split("\n");
  const preview = paths.slice(0, 20).join("\n") || "(none reported)";
  const overflow = paths.length > 20 ? "\n… " + (paths.length - 20) + " more" : "";
  return body + "\n\nParent thread: " + vars["thread.id"] + "\nChanged files:\n" + preview + overflow;
}
