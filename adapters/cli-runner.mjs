import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

/**
 * Multi-CLI adapter supporting verified headless flags & JSON envelopes:
 * - claude  (Claude Code CLI: `claude -p --output-format json --bare`)
 * - codex   (OpenAI Codex CLI: `codex exec --json --sandbox ... --output-schema`)
 * - agy     (Antigravity CLI: `agy -p --output-format json --mode plan --effort ...`)
 * - gemini  (Gemini CLI: `gemini -p --output-format json --approval-mode ...`)
 * - api     (OpenAI-compatible HTTP endpoint — read/proposal only)
 * - custom  (Template via `--cmd` supporting {{promptFile}}, {{schemaFile}}, {{mode}}, {{role}}, {{model}})
 * - prompt  (Zero-CLI handoff pack mode)
 */

const SOFT_DENY_REGEX = /(?:soft-denied|requires approval|permission denied|not allowed in headless)/i;

const CLI_BUILDERS = {
  claude: (prompt, mode, opts = {}) => {
    const args = [
      "-p",
      prompt,
      "--output-format",
      "json",
      "--bare",
      "--allowedTools",
      mode === "read" ? "Read,Grep,Glob" : "Read,Edit,Write,Bash,Grep,Glob",
      "--permission-mode",
      "dontAsk",
      "--max-turns",
      mode === "read" ? "8" : "20",
    ];
    if (opts.model) args.push("--model", opts.model);
    if (opts.schemaFile) args.push("--json-schema", fs.readFileSync(opts.schemaFile, "utf8"));
    return { cmd: "claude", args };
  },
  codex: (prompt, mode, opts = {}) => {
    const args = [
      "exec",
      prompt,
      "--json",
      "--sandbox",
      mode === "read" ? "read-only" : "workspace-write",
    ];
    if (opts.model) args.push("--model", opts.model);
    if (opts.schemaFile) args.push("--output-schema", opts.schemaFile);
    return { cmd: "codex", args };
  },
  agy: (prompt, mode, opts = {}) => {
    const args = ["-p", prompt, "--output-format", "json"];
    if (mode === "read") {
      args.push("--mode", "plan");
    }
    if (opts.model) args.push("--model", opts.model);
    if (opts.effort) {
      args.push("--effort", opts.effort);
    } else if (mode === "read") {
      // Pin lower thinking effort on read/audit roles to curb thinking-token overhead
      args.push("--effort", "medium");
    }
    if (opts.timeoutMs) {
      args.push("--print-timeout", `${Math.max(30, Math.ceil(opts.timeoutMs / 1000))}s`);
    }
    if (opts.schemaFile) args.push("--json-schema", opts.schemaFile);
    return { cmd: "agy", args };
  },
  gemini: (prompt, mode, opts = {}) => {
    const args = ["-p", prompt, "--output-format", "json"];
    // Gemini CLI: plan for read-only; auto_edit approves edits only (leaves no shell tool)
    args.push("--approval-mode", mode === "read" ? "plan" : "auto_edit");
    if (opts.model) args.push("--model", opts.model);
    return { cmd: "gemini", args };
  },
};

export function listSupportedClis() {
  return [...Object.keys(CLI_BUILDERS), "api", "custom", "prompt"];
}

function runProcess(cmd, args, { cwd, timeoutMs = 180_000, useShell = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: useShell,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGINT");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      reject(new Error(`Timed out after ${timeoutMs}ms running ${cmd}`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to launch "${cmd}": ${err.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr, exitCode: code });
      } else {
        reject(new Error(`${cmd} exited with code ${code}: ${stderr.slice(0, 500) || stdout.slice(0, 500)}`));
      }
    });
  });
}

async function runDirectApi(prompt, { timeoutMs = 180_000, mode = "read", model: modelOverride = "" } = {}) {
  if (mode === "write") {
    throw new Error(
      'Adapter "api" is text-only and cannot edit files directly. Use it for read/filter/proposal roles (or switch writer roles to claude/codex/agy/custom).'
    );
  }
  const baseUrl = (process.env.QA_API_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const apiKey = process.env.QA_API_KEY || process.env.OPENAI_API_KEY || "";
  const model = modelOverride || process.env.QA_API_MODEL || "gpt-4o-mini";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        messages: [
          {
            role: "system",
            content: "Respond ONLY with the strict JSON object requested by the user prompt.",
          },
          { role: "user", content: prompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`API HTTP ${res.status}: ${body.slice(0, 400)}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error("API response missing choices[0].message.content");
    return { stdout: content, stderr: "", apiUsage: data.usage ?? null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Guard against documented CLI edge cases:
 * - Claude Code issue #36811: `--output-format json` occasionally omits `result`.
 * - Antigravity CLI headless mode: soft-denied tools still exit 0 with stderr notice.
 */
function inspectCliOutput(adapter, stdout, stderr) {
  const softDenied = SOFT_DENY_REGEX.test(stderr || "");
  if (adapter === "claude") {
    try {
      const parsed = JSON.parse(String(stdout).trim());
      if (parsed && typeof parsed === "object" && !("result" in parsed) && !("structured_output" in parsed)) {
        throw new Error('Claude Code JSON envelope missing "result" and "structured_output" fields (known CLI edge case #36811).');
      }
      if (parsed?.subtype && parsed.subtype !== "success") {
        throw new Error(`Claude Code terminated with subtype "${parsed.subtype}".`);
      }
    } catch (err) {
      if (/missing "result"|terminated with subtype/.test(err.message)) throw err;
    }
  }
  if (adapter === "agy") {
    try {
      const parsed = JSON.parse(String(stdout).trim());
      if (parsed?.status && parsed.status !== "SUCCESS") {
        throw new Error(`agy returned status "${parsed.status}": ${parsed.error || "unknown error"}`);
      }
    } catch (err) {
      if (/agy returned status/.test(err.message)) throw err;
    }
  }
  return { softDenied };
}

/**
 * Runs an adapter and returns full metadata (`raw`, `stderr`, `apiUsage`, `softDenied`)
 * so the token tracker and orchestrator can inspect exact usage and denials.
 */
export async function runAdapterWithMeta({
  adapter,
  prompt,
  cwd,
  mode = "read",
  role = "agent",
  attempt = 1,
  customCmd = "",
  timeoutMs = 180_000,
  mockHandler = null,
  jsonSchema = null,
  model = "",
  effort = "",
}) {
  if (adapter === "mock") {
    if (typeof mockHandler !== "function") {
      throw new Error("Mock adapter requires a mockHandler function.");
    }
    const out = await mockHandler({ role, mode, prompt, cwd, attempt, model });
    if (out && typeof out === "object" && "raw" in out && "usage" in out) {
      return { raw: out.raw, stderr: "", mockUsage: out.usage, softDenied: false };
    }
    return { raw: out, stderr: "", mockUsage: null, softDenied: false };
  }

  if (adapter === "api") {
    const res = await runDirectApi(prompt, { timeoutMs, mode, model });
    return { raw: res.stdout, stderr: res.stderr, apiUsage: res.apiUsage, softDenied: false };
  }

  const tmpDir = jsonSchema || adapter === "custom" ? fs.mkdtempSync(path.join(os.tmpdir(), "fqa-run-")) : null;
  let schemaFile = null;
  try {
    if (jsonSchema && tmpDir) {
      schemaFile = path.join(tmpDir, `${role}-schema.json`);
      fs.writeFileSync(schemaFile, JSON.stringify(jsonSchema), "utf8");
    }

    if (adapter === "custom") {
      if (!customCmd) {
        throw new Error('Adapter "custom" requires --cmd template (e.g. --cmd "mycli run --file {{promptFile}}").');
      }
      const promptFile = path.join(tmpDir, `${role}-attempt-${attempt}.md`);
      fs.writeFileSync(promptFile, prompt, "utf8");
      const quoteShell = (value) => {
        const str = String(value ?? "");
        if (process.platform === "win32") {
          return `"${str.replace(/"/g, '\\"')}"`;
        }
        return `'${str.replace(/'/g, `'\\''`)}'`;
      };
      const command = customCmd
        .replaceAll("{{promptFile}}", quoteShell(promptFile))
        .replaceAll("{{schemaFile}}", schemaFile ? quoteShell(schemaFile) : quoteShell(""))
        .replaceAll("{{mode}}", quoteShell(mode))
        .replaceAll("{{role}}", quoteShell(role))
        .replaceAll("{{model}}", quoteShell(model || ""));
      const res = await runProcess(command, [], { cwd, timeoutMs, useShell: true });
      return { raw: res.stdout, stderr: res.stderr, softDenied: SOFT_DENY_REGEX.test(res.stderr) };
    }

    const builder = CLI_BUILDERS[adapter];
    if (!builder) {
      throw new Error(`Unsupported CLI adapter "${adapter}". Supported: ${listSupportedClis().join(", ")}`);
    }

    const { cmd, args } = builder(prompt, mode, { schemaFile, model, effort, timeoutMs });
    const res = await runProcess(cmd, args, { cwd, timeoutMs });
    const { softDenied } = inspectCliOutput(adapter, res.stdout, res.stderr);
    return { raw: res.stdout, stderr: res.stderr, softDenied };
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function runWithAdapter(options) {
  const res = await runAdapterWithMeta(options);
  return res.raw;
}
