import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  allocateCallsign,
  BEATLES_CALLSIGNS,
  BOSSA_NOVA_CALLSIGNS,
  DEFAULT_CALLSIGN_POOL,
  GRATEFUL_DEAD_CALLSIGNS,
  JAZZ_CALLSIGNS,
} from "../src/shared/callsigns.js";
import {
  formatTeamRoster,
  loadAllSystemPrompts,
  loadAllTemplates,
  prepareTemplateForEdit,
  renderSystemPromptBody,
  renderTeamTemplateForAgent,
  resetTemplateOverride,
} from "../src/shared/templates.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Curated musician callsigns", () => {
  it("contains 73 unique lowercase handles across the 4 approved buckets", () => {
    expect(GRATEFUL_DEAD_CALLSIGNS).toHaveLength(16);
    expect(JAZZ_CALLSIGNS).toHaveLength(34);
    expect(BOSSA_NOVA_CALLSIGNS).toHaveLength(19);
    expect(BEATLES_CALLSIGNS).toHaveLength(4);
    expect(DEFAULT_CALLSIGN_POOL).toHaveLength(73);
    expect(new Set(DEFAULT_CALLSIGN_POOL).size).toBe(73);
    for (const handle of DEFAULT_CALLSIGN_POOL) {
      expect(handle).toMatch(/^[a-z]+$/);
    }
  });

  it("deterministically allocates the first inactive callsign and handles overflow", () => {
    expect(allocateCallsign([])).toBe("jerry");
    expect(allocateCallsign(["jerry", "bobby"])).toBe("phil");
    // Reclaims inactive callsigns
    expect(allocateCallsign(["bobby", "phil"])).toBe("jerry");
    // Full pool falls back to numbered suffix
    expect(allocateCallsign(DEFAULT_CALLSIGN_POOL)).toBe("jerry-2");
    // Custom pool override
    expect(allocateCallsign(["coltrane"], ["coltrane", "davis"])).toBe("davis");
  });
});

describe("Team Markdown templates", () => {
  it("loads built-in templates and honors repo > user > builtin priority", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-tpl-"));
    tempDirs.push(tmp);
    const repoRoot = join(tmp, "repo");
    const hq2Home = join(tmp, "home");
    mkdirSync(join(repoRoot, ".hq2", "templates"), { recursive: true });
    mkdirSync(join(hq2Home, "templates"), { recursive: true });

    writeFileSync(
      join(hq2Home, "templates", "delivery.md"),
      "---\nname: delivery\ndescription: user override\ntask: required\n---\n## Shared\nUser shared\n## Rest\nUser rest\n",
    );
    writeFileSync(
      join(repoRoot, ".hq2", "templates", "delivery.md"),
      "---\nname: delivery\ndescription: repo override\ntask: required\n---\n## Shared\nRepo shared\n## Rest\nRepo rest\n",
    );

    const list = loadAllTemplates({ repoRoot, hq2Home });
    const names = list.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["jam", "spotlight", "red-team", "delivery", "investigate"]),
    );
    expect(names).not.toContain("feature");
    expect(names).not.toContain("peers");

    const delivery = list.find((t) => t.name === "delivery")!;
    expect(delivery.source).toBe("repo");
    expect(delivery.description).toBe("repo override");
  });

  it("renders standing cooperation models without static Teammates and matches decoupled ## Role: sections", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-tpl-roles-"));
    tempDirs.push(tmp);
    const templates = loadAllTemplates({ hq2Home: tmp });
    const jam = templates.find((t) => t.name === "jam")!;
    const spotlight = templates.find((t) => t.name === "spotlight")!;
    const delivery = templates.find((t) => t.name === "delivery")!;
    const redTeam = templates.find((t) => t.name === "red-team")!;
    const investigate = templates.find((t) => t.name === "investigate")!;

    // All 5 built-in cooperation models are standing-friendly (task: optional) and rely on `hq2 peers` (no static Teammates block)
    for (const tpl of [jam, spotlight, delivery, redTeam, investigate]) {
      expect(tpl.taskRequirement).toBe("optional");
      expect(tpl.rawContent).not.toContain("{{team.roster}}");
      expect(tpl.rawContent).toContain("hq2 peers");
    }

    const baseCtx = {
      team: {
        name: "formal-verification",
        channel: "#hq/formal-verification",
        baseRef: "main",
      },
      agent: {
        name: "hunter",
        profile: "formal-verification-hunter",
        branch: "main",
        host: "local",
        cwd: "/repo",
        harness: "claude",
      },
      repo: { name: "expect2", root: "/repo" },
      board: { flags: "--scope acme --name eng" },
    };

    // 1. Collective `jam`: no fixed roles, strips {{#if task}} cleanly when no task
    const renderedJam = renderTeamTemplateForAgent(jam, baseCtx);
    expect(renderedJam.persistentRules).toContain("Collective Jam");
    expect(renderedJam.persistentRules).not.toContain("Team Focus:");
    expect(renderedJam.persistentRules).not.toContain("Teammates:");

    // 2. Decoupled `role` on `spotlight`: callsign `hunter` with role `breaker` gets `## Role: breaker`!
    const renderedBreaker = renderTeamTemplateForAgent(spotlight, {
      ...baseCtx,
      agent: { ...baseCtx.agent, role: "breaker" },
      task: "Improve TS spine fidelity",
    });
    expect(renderedBreaker.persistentRules).toContain("(role: `breaker`)");
    expect(renderedBreaker.persistentRules).toContain("Improve TS spine fidelity");
    expect(renderedBreaker.initialPrompt).toContain("executable breaker cases");

    // Without role, callsign `hunter` on `spotlight` gets `## Rest` (fluid spotlight)
    const renderedFluid = renderTeamTemplateForAgent(spotlight, baseCtx);
    expect(renderedFluid.persistentRules).not.toContain("(role:");
    expect(renderedFluid.initialPrompt).toContain("claim the spotlight explicitly");

    // 3. `delivery` with role `lead` vs default `## Rest`
    const renderedLead = renderTeamTemplateForAgent(delivery, {
      ...baseCtx,
      agent: { ...baseCtx.agent, role: "lead" },
      task: "Add metered Stripe billing",
    });
    expect(renderedLead.initialPrompt).toContain("non-overlapping implementation slices");

    // 4. Custom user template with `task: required` still enforces task requirement
    mkdirSync(join(tmp, "templates"), { recursive: true });
    writeFileSync(
      join(tmp, "templates", "strict.md"),
      "---\nname: strict\ndescription: requires task\ntask: required\n---\n## Shared\nStrict {{task}}\n## Rest\nDo {{task}}\n",
    );
    const strictTpl = loadAllTemplates({ hq2Home: tmp }).find((t) => t.name === "strict")!;
    expect(() => renderTeamTemplateForAgent(strictTpl, baseCtx)).toThrow(/requires a task prompt/);
  });

  it("loads all built-in system prompts, honors repo > user > plugin > builtin priority, and supports edit/reset", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-sys-"));
    tempDirs.push(tmp);
    const repoRoot = join(tmp, "repo");
    const hq2Home = join(tmp, "home");
    const pluginDir = join(tmp, "plugin");
    mkdirSync(join(pluginDir, "templates", "system"), { recursive: true });
    mkdirSync(repoRoot, { recursive: true });

    const builtinList = loadAllSystemPrompts({ hq2Home });
    const builtinNames = builtinList.map((s) => s.name);
    expect(builtinNames).toEqual(
      expect.arrayContaining([
        "board-notice-joined",
        "board-notice-left",
        "board-notice-moved",
        "board-notice-removed",
        "board-wakeup",
        "board-wakeup-batch",
        "codex-team-rules",
        "import-standalone",
        "join-team",
        "join-team-fallback",
        "resume-boot",
        "resume-crash",
        "standalone-board-rules",
      ]),
    );
    // Standalone import is empty by default (silent)
    expect(builtinList.find((s) => s.name === "import-standalone")!.body).toBe("");

    // Plugin overrides `board-wakeup` and contributes custom `escalation`
    const pluginWakeup = join(pluginDir, "templates", "system", "board-wakeup.md");
    const pluginCustom = join(pluginDir, "templates", "system", "escalation.md");
    writeFileSync(
      pluginWakeup,
      "---\nname: board-wakeup\nkind: system\ndescription: Plugin wakeup\nvariables:\n  - event.threadId\n---\nPlugin ping {{event.threadId}}\n",
    );
    writeFileSync(
      pluginCustom,
      "---\nname: escalation\nkind: system\ndescription: Escalate alert\nvariables:\n  - severity\n---\nEscalate [{{severity}}]\n",
    );

    const withPlugin = loadAllSystemPrompts({
      hq2Home,
      repoRoot,
      pluginSystemTemplateFiles: [
        { pluginId: "ops-pack", filePath: pluginWakeup },
        { pluginId: "ops-pack", filePath: pluginCustom },
      ],
    });
    const wakeupFromPlugin = withPlugin.find((s) => s.name === "board-wakeup")!;
    expect(wakeupFromPlugin.source).toBe("plugin");
    expect(wakeupFromPlugin.pluginId).toBe("ops-pack");
    expect(renderSystemPromptBody(wakeupFromPlugin.body, { "event.threadId": "th-9" })).toBe(
      "Plugin ping th-9",
    );

    // Prepare user override -> copies plugin content into ~/.hq2/templates/system/
    const preparedUser = prepareTemplateForEdit({
      kind: "system",
      name: "board-wakeup",
      scope: "user",
      hq2Home,
      repoRoot,
      pluginSystemTemplateFiles: [{ pluginId: "ops-pack", filePath: pluginWakeup }],
    });
    expect(preparedUser.created).toBe(true);
    writeFileSync(
      preparedUser.filePath,
      "---\nname: board-wakeup\nkind: system\ndescription: User wakeup\n---\nUser ping {{event.threadId}}\n",
    );
    const withUser = loadAllSystemPrompts({
      hq2Home,
      repoRoot,
      pluginSystemTemplateFiles: [{ pluginId: "ops-pack", filePath: pluginWakeup }],
    });
    expect(withUser.find((s) => s.name === "board-wakeup")!.source).toBe("user");

    // Prepare repo override -> beats user
    const preparedRepo = prepareTemplateForEdit({
      kind: "system",
      name: "board-wakeup",
      scope: "repo",
      hq2Home,
      repoRoot,
    });
    writeFileSync(
      preparedRepo.filePath,
      "---\nname: board-wakeup\nkind: system\ndescription: Repo wakeup\n---\nRepo ping {{event.threadId}}\n",
    );
    const withRepo = loadAllSystemPrompts({
      hq2Home,
      repoRoot,
      pluginSystemTemplateFiles: [{ pluginId: "ops-pack", filePath: pluginWakeup }],
    });
    expect(withRepo.find((s) => s.name === "board-wakeup")!.source).toBe("repo");

    // Reset repo & user overrides -> falls back to plugin
    expect(
      resetTemplateOverride({ kind: "system", name: "board-wakeup", scope: "repo", hq2Home, repoRoot })
        .deleted,
    ).toBe(true);
    expect(
      resetTemplateOverride({ kind: "system", name: "board-wakeup", scope: "user", hq2Home, repoRoot })
        .deleted,
    ).toBe(true);
    const backToPlugin = loadAllSystemPrompts({
      hq2Home,
      repoRoot,
      pluginSystemTemplateFiles: [{ pluginId: "ops-pack", filePath: pluginWakeup }],
    });
    expect(backToPlugin.find((s) => s.name === "board-wakeup")!.source).toBe("plugin");
  });
});
