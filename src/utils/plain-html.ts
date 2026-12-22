import { access } from "node:fs/promises";
import { resolve } from "node:path";

export const PLAIN_HTML = "This folder is a plain HTML site: it has an index.html and no package.json.";

/** Files that make the folder a project with its own build or server. */
const PROJECT_FILES = ["package.json", "requirements.txt", "pyproject.toml", "setup.py", "Pipfile", "Dockerfile"];

const present = (path: string) => access(path).then(() => true, () => false);

/** The index.html of a folder that is a plain HTML site, else null. */
export async function plainHtmlPage(folder: string): Promise<string | null> {
  const page = resolve(folder, "index.html");
  if (!(await present(page))) return null;
  const project = await Promise.all(PROJECT_FILES.map((name) => present(resolve(folder, name))));
  return project.includes(true) ? null : page;
}
