import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

/**
 * Multi-CLI adapter supporting:
 * - claude  (Claude Code CLI: `claude -p`)
 * - codex   (OpenAI Codex CLI: `codex exec`)
 * - gemini  (Gemini CLI: `gemini -p`)
 * - agy     (Antigravity CLI: `agy -p`)
 * - api     (Direct OpenAI-compatible HTTP endpoint via env vars)
 * - custom  (Any CLI via `--cmd` template supporting {{promptFile}} and {{mode}})
 * - prompt  (Zero-CLI mode: saves ready-to-paste prompt files)
 */

const CLI_BUILDERS = {
  claude: (prompt, mode) => ({
    cmd: "claude",
    args: [
      "-p",
      prompt,
      "--output-format",
      "json",
      "--allowedTools",
      mode === "read" ? "Read,Grep,Glob" : "Read,Edit,Write,Bash,Grep,Glob",
      "--permission-mode",
      "dontAsk",
      "--max-turns",
      mode === "read" ? "8" : "20",
    ],
  }),
  codex: (prompt, mode) => ({
    cmd: "codex",
    args: [
      "exec",
      prompt,
      "--json",
      "--sandbox",
      mode === "read" ? "read-only" : "workspace-write",
    ],
  }),
  gemini: (prompt) => ({
    cmd: "gemini",
    args: ["-p", prompt, "--output-format", "json"],
  }),
  agy: (prompt) => ({
    cmd: "agy",
    args: ["-p", prompt, "--output-format", "json"],
  }),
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
        resolve(stdout);
      } else {
        reject(new Error(`${cmd} exited with code ${code}: ${stderr.slice(0, 500) || stdout.slice(0, 500)}`));
      }
    });
  });
}

async function runDirectApi(prompt, { timeoutMs = 180_000 } = {}) {
  const baseUrl = (process.env.QA_API_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const apiKey = process.env.QA_API_KEY || process.env.OPENAI_API_KEY || "";
  const model = process.env.QA_API_MODEL || "gpt-4o-mini";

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
    return content;
  } finally {
    clearTimeout(timer);
  }
}

export async function runWithAdapter({
  adapter,
  prompt,
  cwd,
  mode = "read",
  role = "agent",
  attempt = 1,
  customCmd = "",
  timeoutMs = 180_000,
  mockHandler = null,
}) {
  if (adapter === "mock") {
    if (typeof mockHandler !== "function") {
      throw new Error("Mock adapter requires a mockHandler function.");
    }
    return mockHandler({ role, mode, prompt, cwd, attempt });
  }

  if (adapter === "api") {
    return runDirectApi(prompt, { timeoutMs });
  }

  if (adapter === "custom") {
    if (!customCmd) {
      throw new Error('Adapter "custom" requires --cmd template (e.g. --cmd "mycli run --file {{promptFile}}").');
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-prompt-"));
    const promptFile = path.join(tmpDir, `${role}-attempt-${attempt}.md`);
    fs.writeFileSync(promptFile, prompt, "utf8");
    try {
      const command = customCmd
        .replaceAll("{{promptFile}}", JSON.stringify(promptFile))
        .replaceAll("{{mode}}", mode)
        .replaceAll("{{role}}", role);
      return await runProcess(command, [], { cwd, timeoutMs, useShell: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const builder = CLI_BUILDERS[adapter];
  if (!builder) {
    throw new Error(`Unsupported CLI adapter "${adapter}". Supported: ${listSupportedClis().join(", ")}`);
  }

  const { cmd, args } = builder(prompt, mode);
  return runProcess(cmd, args, { cwd, timeoutMs });
}
