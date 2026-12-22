# Skills contract (version 1)

The desktop has one global skill catalog. Each skill ID appears once, with its source, the definitions it hides, and a single activation control. The enabled state belongs to the user profile and is the same in every workspace and runtime. Skills discovered inside a repository are the exception: they stay project-scoped.

Implementation:
- `src/skills/codex.ts`: discovery.
- `src/skills/icon.ts`: finds a skill's own icon.
- `src/skills/activation.ts`: the global activation store and its migration.
- `src/desktop/skill-catalog.ts`: precedence, merging, the catalog and the profile migration.
- `src/desktop/skills-api.ts`: routes.
- `src/desktop/server.ts` and `src/desktop/extensions-api.ts`: wiring, imports and runtime resolution.
- `src/cli.ts`: the CLI applies the same choices.

Tests: `test/desktop/skills-api.test.mjs`, `test/skills/codex.test.mjs`, `test/skills/icon.test.mjs` and `test/runtime/capabilities.test.mjs`.

## Audit before this change

- **`~/.codex/skills/<id>/SKILL.md` was already discovered**, by `discoverCodexSkills`, in the CLI and the desktop. `$CODEX_HOME/skills` replaces it when set. `~/.agents/skills`, `/etc/codex/skills` and the repository's `.agents/skills` and `.codex/skills` were discovered too.
- **Codex's bundled skills were not discovered.** Codex keeps them in `~/.codex/skills/.system/<id>/`, for example `skill-creator` and `skill-installer`. The `.system` folder failed the ID pattern and was skipped. It is now a discovery location.
- **Activation had two sources of truth.**
  - Desktop skills carried their own `enabled` flag, which was global.
  - Every skill also had a per-workspace, per-runtime capability choice in `<penguinHome>/capabilities/<workspace-hash>.<runtime>.json`.
  - Native desktop runs ignored the capability choice for configured skills, so the same skill could look enabled in one list and disabled in another.
- **Desktop skills replaced the whole configured list.** The first desktop edit copied every configured skill into the profile, including the built-ins and any skills from the active project's `penguin.json`. After that the profile list hid built-ins and `penguin.json` skills, and project skills were copied into a global list.

## Sources and precedence

When two sources define the same ID, the first one in this order wins. The others are listed in the winner's `shadows` and are never loaded.

| # | `source.kind` | Location | Edit or remove here | Scope |
| --- | --- | --- | --- | --- |
| 1 | `penguin` | The user's own desktop skills, in the desktop profile | Yes | global |
| 2 | `config` / `builtin` | Configured skills: `penguin.json` (user, profile, or a trusted project) or Penguin's built-ins | No | global |
| 3 | `plugin` | Skills of an installed plugin | No (follows the plugin) | global |
| 4 | `project` | Trusted repository `.agents/skills`, `.codex/skills` (nearest folder first) | No | project |
| 5 | `agents` | `~/.agents/skills` | No | global |
| 6 | `codex` | `$CODEX_HOME/skills` (default `~/.codex/skills`) | No | global |
| 7 | `codex-system` | `$CODEX_HOME/skills/.system` (bundled with Codex) | No | global |
| 8 | `system` | `/etc/codex/skills` | No | global |
| 9 | `project` (untrusted) | Repository skills without project trust | No | project |

Notes:
- **Built-in or config.** A configured skill is `builtin` when it is identical to one of Penguin's defaults; otherwise it is `config`. A `penguin.json` that defines `skills` replaces the built-in list, as before.
- **Display names.** They need not be unique. Entries that share a name with other IDs list them in `sameName`; slash commands and activation always use the ID.
- **New skills.** A new user skill can never take an ID that is already in the catalog (`skill_exists`), so creating or importing a skill never hides another one. A user skill that already hides a built-in, from before the migration, stays editable and lists the built-in in `shadows`.
- **Untrusted repository skills.** Without project trust they are listed with `state: "untrusted"` and cannot be invoked or switched on.

## Activation: one control

`<penguinHome>/skills/activation.json`, owner-only:

```ts
{ version: 1, migrated?: true, skills: { "skill:<id>": { enabled: boolean, revision?: string, updatedAt: string } } }
```

- **Global skills** (every source except `project`): the entry is the only switch. It applies to every workspace, to every runtime that offers skills, to the desktop and to the CLI.
  - No entry: the definition's own default applies. Built-ins are on, and `penguin.json` can say `enabled: false`.
  - `PATCH /api/skills/:id`, `PATCH /api/capabilities` with a `skill:` ID, and the legacy `toggleSkill` preference all write this entry.
  - Per-workspace capability choices for global skills are ignored.
- **Project skills** keep the workspace's capability choice. Repository skills belong to the repository, and their IDs may collide across unrelated repositories.
- **Codex.** Enabling a skill records the revision of its definition (sha256 of name and instructions). The Codex runtime injects a configured skill only when that revision matches. After the definition changes, `GET /api/capabilities?runtime=codex` reports `reason: "opt-in"` until the user enables the skill again. Native Penguin runs use any enabled skill.
- **Plugin skills** are on exactly when their plugin is active. Switch the plugin, not the skill (`toggleable: false`).

Loading a skill adds instructions only. It never grants file, browser, shell, MCP or tool permissions, and it never changes the sandbox or project trust. Repository skills still require project trust.

## Migration

Both steps run once, are idempotent, and never overwrite a saved choice.

1. **Desktop profile** (Electron startup, `migrateSkillPreferences`):
   - Unchanged copies of built-in skills are removed from the profile; they come from Penguin again.
   - Changed copies stay as the user's own skills and keep hiding the built-in.
   - Skills the profile had disabled, and built-ins the user had removed, are recorded as globally disabled before the profile is saved. A removed built-in therefore stays off rather than coming back.
   - The profile then holds only the user's own skills, and new edits no longer copy configured skills into it.
2. **Workspace choices** (`migrateSkillActivation`, on desktop start): `skill:` entries in every `<penguinHome>/capabilities/*.json` are folded in.
   - A skill that was disabled in any workspace or runtime is disabled globally, because loading fewer instructions is the safe direction.
   - Otherwise, a Codex opt-in revision is kept as an enabled choice.
   - The old files are left in place; their `skill:` entries no longer apply to global skills.

A user who wants a migrated skill back enables it once, and the choice then applies everywhere.

## Catalog entry

```ts
interface CatalogSkill {
  id: string; name: string; description: string; tags: string[];
  source: { kind: "builtin" | "penguin" | "config" | "plugin" | "project" | "agents" | "codex" | "codex-system" | "system";
            label: string; path?: string; pluginId?: string };
  scope: "global" | "project";
  enabled: boolean;               // the saved choice (or the definition's default)
  state: "active" | "disabled" | "untrusted" | "conflict";   // native runtime, requested project
  reason?: "user" | "default_disabled" | "untrusted" | "plugin" | "conflict" | "dependency";
  toggleable: boolean; editable: boolean; removable: boolean;
  invocation: "model" | "explicit";   // explicit: only through its slash command
  revision: string;                   // send back with edits
  shadows: Array<{ kind; label; path? }>;
  sameName?: string[];
  pluginId?: string; argumentHint?: string;
  iconPath?: string;                  // plugin-relative, or relative to a discovered skill's folder
  iconUrl?: string;                   // absent: show initials
}
```

## Icons

A skill shows the first usable icon in this order:

1. `interface.icon_large`, then `interface.icon_small`, from `agents/openai.yaml` (discovered skills and OpenAI plugins). The large icon is the colored logo; the small one is often a single dark color.
2. `assets/icon.svg`, `assets/icon.png`, `icon.svg` or `icon.png` in the skill folder.
3. Plugin skills: the plugin's icon.
4. The skill's initials.

Paths are relative to the skill folder. A discovered skill's icon must stay inside that folder; a plugin skill's icon must stay inside the plugin. URLs, absolute paths, links, files over 256 KiB, and files that are not a PNG or a script-free SVG are skipped. Untrusted repository skills have no icon.

## HTTP API (version 1)

All routes need the app token. `projectId` defaults to the active project; it matters only for project skills and the resolved `state`. Errors are `{ error, code, details? }`.

| Route | Body | Result |
| --- | --- | --- |
| `GET /api/skills?projectId=` | | `{ version: 1, skills: CatalogSkill[], limits }`. No instructions. |
| `GET /api/skills/:id?projectId=` | | `{ version, skill: CatalogSkill & { instructions, path? } }` |
| `GET /api/skills/:id/icon?v=&projectId=` | | The icon of a discovered skill. Use `iconUrl` as given: `v` names the icon file, and any other value is `icon_not_found`. The file is checked again on every read. |
| `PATCH /api/skills/:id` | `{ enabled: boolean, projectId? }` | `{ version, skill }` |
| `POST /api/skills` | `{ name, instructions, description?, tags?, id? }` | 201 `{ version, skill }`. The ID defaults to the name in lowercase with hyphens. |
| `PUT /api/skills/:id` | `{ name, instructions, description?, tags?, revision }` | `{ version, skill }`. User skills only. |
| `DELETE /api/skills/:id?revision=` | | `{ version, removed: true, id }`. User skills only; its saved choice is cleared. |

The existing routes keep working and follow the same rules:
- `POST /api/skills/import` gives the imported skill a free ID that is not already in the catalog.
- `PUT /api/preferences` with `skill`, `toggleSkill` or `removeSkill` uses the same activation and protection.
- `GET /api/bootstrap` still returns `skills`.

| Code | Status | Meaning |
| --- | --- | --- |
| `skill_not_found` | 404 | Not in the catalog. |
| `icon_not_found` | 404 | The skill has no icon of its own, or it changed. |
| `skill_protected` | 403 | Built-in, `penguin.json`, plugin or discovered skill. `details.source` names the source. |
| `skill_not_toggleable` | 409 | Untrusted repository skill or plugin skill. |
| `skill_exists` | 409 | `POST` with an ID already in the catalog. |
| `skill_limit` | 409 | 200 user skills. |
| `revision_conflict` | 409 | The user skill changed since it was read. `details.revision` is current. |
| `too_long`, `invalid_parameter` | 400 | Validation. `details.parameter` names the field. |
| `desktop_required` | 409 | User skills need the installed desktop app. Activation works everywhere. |
| `busy` | 409 | Another short configuration write is in progress; retry. |

Limits: name 80 characters, description 500, instructions 10,000, up to 32 tags of 50 characters, and 200 user skills. Discovered `SKILL.md` files are read up to 48 KiB, with instructions up to 32,000 characters.

Activation changes apply to runs started afterwards. A running run keeps the skills it started with.
