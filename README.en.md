# dsh-plugin-prompt-tool

[中文](README.md) | English

Use the public hooks in [DeepSeek Harness (DSH)](https://deepseek-harness.github.io/deepseek-harness/) to change prompts, tools, and session behavior. Rules define conditions, timing, and actions for the main session or subagents. Modules group rules and capabilities while keeping the existing official session preset.

![Module rules inject content into main sessions or subagents when conditions match](readme/assets/hero.svg)

## What you can do

In the Prompt Tool workspace, you can:

- Edit prompts, personas, conditions, variables, and model parameters for main sessions and subagents
- Create, enable, disable, copy, and share modules; edit custom tools and tool permission rules
- Import SillyTavern presets, character cards, and world books as modules
- Configure ledgers, knowledge retrieval, and continuous memory in modules as needed; knowledge access and continuous memory require separate authorization

## Start using modules

After [installing the plugin](#install-the-plugin) below, open **Prompt Tool** from the sidebar:

1. Select **Modules** in the top-left toolbar and search by name or ID. Select a card's name to browse its rules, or use the switch inside the card to change whether that module runs. Create, import, and the global runtime switch are in the same sidebar. Open the card's additional actions to rename, duplicate, or export it.
2. Use **Active / All** to switch the module scope. **Enable / Disable** applies only to the filtered rules. Select a rule to see its owning module and rule name in the canvas header. **Enable rule** controls that rule alone. Use scope conditions and branches to express main-session and subagent actions within the same rule. The combination view also opens over the canvas.
3. Select a rule by name to open the canvas. The disclosure on its row shows its source. Search across the condition and action groups in the left library. Select an item to inspect it, choose a target, and add it on the right, or drag it onto a valid target. The same inspector edits canvas nodes. Branches and condition groups link directly to their child nodes.
4. Open **Diagnostics** and choose **Run diagnostics**. The latest pre-step lists text actions for the current session. Filter by module, rule, action or result. Expand a row to check whether the plugin kept the text in the batch. Choose **Locate action** to inspect it on the canvas, then return to the same result using the diagnostics icon. Rule totals cover all sessions.

Each instruction file discovered for the session, such as `AGENTS.md` or `CLAUDE.md`, has its own canvas card even when no module rules exist. Select the card to see the path, save status and contents. The file switch controls future delivery of that file. **Path hint** applies globally. Leaving the inspector saves pending edits when possible. On a version conflict, the editor keeps your draft until you confirm a reload.

You can import [YAML](https://yaml.org/)/[JSON](https://www.json.org/json-en.html) module files, folders/[ZIP archives](https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT), SillyTavern presets, [PNG images](https://www.w3.org/TR/png/)/JSON character cards, and world books. New and imported modules start disabled. See [SillyTavern import details](docs/SillyTavern.md) for conversion limits.

Use the right panel to edit node properties, instruction files, module settings, and custom tools. When adding an injection template, use the searchable dialog to choose the template and target module. Click empty canvas to dismiss the current panel, or drag to pan with the node selected. If publication fails after saving module status, retry from the Modules sidebar in any workspace entry point.

On narrow screens, the canvas starts zoomed in for readability. Use the bottom toolbar to fit the full diagram. Selecting a node briefly highlights its directly connected lines in their direction of flow. With reduced motion enabled, the highlight stays static.

All three workspace entry points share browsing position and rule drafts in one layout. Template insertion preserves its declared audience; existing separate rules are never merged automatically. Wait for save confirmation before refreshing. In the terminal interface, use `/prompt-tool` to manage modules. The **Prompt Tool** section in `/settings` has the module runtime switch.

Expand a module card to see its capabilities. Turning off a rule leaves independent capabilities such as retrieval and generation recovery available. Disable the module to turn them off together.

## Install the plugin

Requires DSH `0.3.0-rc.1` or later. On DSH `0.3.0-alpha.1`, keep plugin `6.5.0`. The CLI requires Node.js `^24.22.3 || >=26.13.1` and pnpm on your PATH. Keep plugin `6.3.1` on DSH `0.2.2-rc.2`. In a hand-maintained preset or overlay, rename `tool-executor-native` and `tool-executor-ptc` to `tool-registry-native` and `tool-registry-ptc`, including their `@deepseek-ai/dsh-*` package names. [Requirements](package.json) · [Upgrade notes](CHANGELOG.md)

### Desktop or Web

Use the host’s plugin manager to install into your current profile:

1. Open **Plugins** in the sidebar and select **Add plugin**.
2. Enter `dsh-plugin-prompt-tool`, click **Install**, and follow the prompts to complete the checks and installation.
3. Select **Enable now** after installation. If the host requests a restart, restart the corresponding DSH application or service.

### CLI

These commands install into the `web` profile and start the Web interface:

```sh
dsh plugin --profile web add dsh-plugin-prompt-tool
dsh --profile web
```

For another CLI profile, replace `web` in both commands with its name. Restart that profile if it’s already running. For Desktop, use the plugin manager above. See the [official plugin guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md) for other installation options.

## Data and upgrades

The workbench edits the named files in `$DSH_HOME/.prompt-tool/modules/<id>/rules/`. Refresh after external edits. The module menu can write the current definition to `module.yml`. Confirming an export also updates that file and downloads the same YAML or a ZIP with existing shareable files. Export skips dependency checks and rule compilation. Import and activation still validate the module. If the entire `rules/` directory is missing, the plugin restores it from `module.yml`. Disabling a module preserves its files. Exports exclude private `memory.md`, `data/`, and global variables.

After upgrading the plugin, restart the corresponding DSH application or service to load the new code. Upgrades preserve existing module definitions and private data. Update user copies explicitly to adopt newer built-in module settings. Old content modules remain installed, so review your enabled modules after upgrading.

For old module formats and data migration, see [format conversion](docs/subsystems/params-migration.md#旧格式与显式转换) and [asset transfer](docs/asset-transfer.md).

## Configure further

These reference documents are in Chinese:

| Task | Documentation |
| --- | --- |
| Write modules and find YAML examples | [Module authoring guide](skills/dsh-module/SKILL.md) · [Field reference](module.yml) |
| Configure variables, personas, and instruction policies | [Variables and templates](docs/subsystems/variables.md) · [Personas and instruction policies](docs/subsystems/params-editors.md) |
| Configure injection points, tools, and advanced actions | [Engine guide](docs/engine-reuse.md) · [Injection point contracts](docs/injection-point-contracts.md) |
| Import character cards and world books, or share modules | [SillyTavern conversion](docs/SillyTavern.md) · [Asset transfer](docs/asset-transfer.md) |

## Built-in modules

Enable, disable, or replace these modules as needed:

- **Ponytail**: Injects concise, pragmatic engineering rules with lite/full/ultra levels; sourced from [ponytail](https://github.com/DietrichGebert/ponytail).
- **Caveman**: Keeps technical facts while shortening replies, with caveman/ultracave/megacave levels; adapted from [caveman](https://github.com/JuliusBrussee/caveman).
- **PTC mode** reuses the preset’s existing `run_code` entry, including a third-party provider’s SDK. When the entry is missing, the plugin can mount the official PTC root for that Agent.
- **Skill surface**: Uses `skill_search` and `skill_load` to discover and load skills on demand. New installations exclude only `skill-catalog` messages. To update an existing module, note your current list, choose **Exclude only** in **Filter injected messages**, add `skill-catalog`, and save.
- **Soul**: Provides criteria, structured ledgers, authorized retrieval, and a dynamic SELF for persistent identity; adapted from [dsh-agent-soul](https://github.com/cyanwell/dsh-agent-soul).
- **Tool surface**: Keeps core tools visible and unlocks others on demand through `tool_search`.

## Develop locally

To reproduce the release checks, use a clean Windows checkout with the Node.js version from [GitHub Actions](.github/actions/setup/action.yml) and the pnpm version in the `packageManager` field of [package.json](package.json).

```sh
pnpm install --frozen-lockfile
pnpm run verify:ci
git diff --check
```

`verify:ci` runs type checking, lint, the build and full test suite, host contract checks, and a package installation smoke test. Pull requests targeting `dev` or `main` run the same command on a Windows runner. Release tags run it again before publishing to npm.

After building, install locally through the DSH plugin manager using `link:` followed by the repository’s absolute path. Restart the host after code changes.

## Project status

The project is receiving updates; the latest release is [v6.1.0 (2026-11-17)](https://github.com/Czerror/dsh-plugin-prompt-tool/releases/tag/v6.1.0).

## License and sources

This project uses the [MIT license](LICENSE). Some capabilities draw on or adapt [dsh-anchored-standard](https://github.com/xiaobright/dsh-anchored-standard), [dsh-router-standard](https://github.com/yjh051108/dsh-router-standard), and [dsh-super-injector](https://github.com/yjh051108/dsh-super-injector). See [third-party licenses](engine/THIRD_PARTY_LICENSES) for copyright and license details.
