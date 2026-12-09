/**
 * Install commands that doctor, plan, and the skill give an agent. The agent may run them in a repo it
 * does not trust yet. A package manager run in a repo reads that repo's files. npm reads the .npmrc and
 * package files of the folder it installs into, and they can name the registry, the program npm runs as
 * git, and the URL each package comes from. cargo reads .cargo/config.toml, whose aliases win over an
 * installed subcommand. So each command here runs from the home folder, or installs into a new temp
 * folder that holds no repo file and copies the result in.
 */

/**
 * Installs npm packages into a new folder of their own in the repo, tests/e2e by default. npm installs them
 * into a new temp folder, with scripts off, so no .npmrc, package.json, or lockfile in the repo is read.
 * Then `mkdir` makes the folder, and fails when anything is at that path already: a folder, a file, or a
 * link the repo put there. cp then copies into an empty folder this command made, so it replaces no file
 * and follows no link inside it. `pkgs` are names va chooses, never names read from the repo.
 */
export function ownFolderInstall(pkgs: string[], folder = "tests/e2e"): string {
  const parent = folder.split("/").slice(0, -1).join("/");
  return `T=$(mktemp -d) && npm install --prefix "$T" --ignore-scripts ${pkgs.join(" ")} && ${parent ? `mkdir -p ${parent} && ` : ""}mkdir ${folder} && cp -R "$T"/. ${folder}/`;
}

/** Kani's install. From the home folder, cargo reads no repo's .cargo/config.toml, so no alias there runs in place of cargo-kani. */
export const KANI_INSTALL = "(cd ~ && cargo install --locked kani-verifier && cargo kani setup)";

/** Quint, a global npm install. From the home folder, npm reads no repo's .npmrc. */
export const QUINT_INSTALL = "(cd ~ && npm i -g @informalsystems/quint)";

/** A Python package for the Python on PATH, installed from the home folder like every tool that does not belong to the repo. */
export function pipInstall(pkg: string): string {
  return `(cd ~ && pip install ${pkg})`;
}
