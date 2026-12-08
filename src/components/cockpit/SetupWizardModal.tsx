"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, ChevronLeft, ChevronRight, RefreshCw, Upload, X } from "lucide-react";
import type {
  HarnessSetupProfile,
  SetupGuardrailCandidate,
  SetupGuardrailKind,
  SetupProjectCandidate,
  SetupProjectCategory,
} from "@/lib/engine/types";
import { fetchSetupState } from "./useLiveSnapshot";

type Step = 1 | 2 | 3;
type Priority = SetupGuardrailCandidate["priority"];
type RecapSelections = {
  confirmedProjects?: { id?: string; name: string; aliases?: string[]; confirmed?: boolean }[];
  confirmedGuardrails?: { id?: string; label: string; enabled?: boolean }[];
};

interface SetupWizardModalProps {
  initialStep: Step;
  maskPrivate: boolean;
  onClose: () => void;
  onSaved: () => void;
  saveSetupProfile: (profile: HarnessSetupProfile) => Promise<HarnessSetupProfile>;
}

const STEPS = ["Discover & Import", "Curate Projects & Workspaces", "Curate Guardrails & Watchlist"] as const;
const CATEGORIES: Record<SetupProjectCategory, string> = {
  company: "Company",
  personal: "Personal",
  school: "School",
  infrastructure: "Infrastructure",
  creative: "Creative",
  other: "Other",
};
const KINDS: Record<SetupGuardrailKind, string> = {
  regex_prose: "Prose",
  regex_cmd: "Shell",
  phrase_watch: "Watch",
  config_watch: "Config",
};
const SOURCES: Record<SetupProjectCandidate["source"], string> = {
  local_harvest: "Local",
  recap_preset: "Chat Recap",
  user: "Custom",
};
const PRIORITIES: Priority[] = ["P0", "P1", "P2"];
const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300";
const BUTTON = `inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md border border-white/[0.08] bg-[#0e0e11] px-3 text-xs font-medium text-zinc-200 hover:bg-white/[0.07] disabled:pointer-events-none disabled:opacity-45 ${FOCUS}`;
const PRIMARY = `inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-emerald-300 px-3.5 text-xs font-semibold text-[#08080a] hover:bg-emerald-200 disabled:pointer-events-none disabled:opacity-45 ${FOCUS}`;
const FIELD = `min-h-11 w-full min-w-0 rounded-md border border-white/[0.08] bg-[#08080a] px-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 sm:text-xs ${FOCUS}`;
const PILL = "max-w-full rounded border border-white/[0.08] px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-zinc-400 [overflow-wrap:anywhere]";

function projectKeys(project: { id?: string; name: string; aliases?: string[] }): string[] {
  return [project.id ?? "", project.name, ...(project.aliases ?? [])]
    .map((value) => value.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, ""));
}

function sameProject(first: Parameters<typeof projectKeys>[0], second: Parameters<typeof projectKeys>[0]): boolean {
  const keys = projectKeys(second);
  return projectKeys(first).some((key) => key && keys.includes(key));
}

function sameRule(first: { id?: string; label: string }, second: { id?: string; label: string }): boolean {
  return Boolean(first.id && first.id === second.id) || first.label.trim().toLowerCase() === second.label.trim().toLowerCase();
}

function mergeRows<T extends { id: string }>(
  fresh: T[], previous: T[], merge: (row: T, prior: T) => T, replacement: (row: T, prior: T) => boolean,
): T[] {
  const priorById = new Map(previous.map((row) => [row.id, row]));
  const refreshed = fresh.map((row) => {
    const prior = priorById.get(row.id) ?? [...priorById.values()].find((candidate) => replacement(row, candidate));
    if (prior) priorById.delete(prior.id);
    return prior ? merge(row, prior) : row;
  });
  return [...refreshed, ...priorById.values()];
}

function mergeHarvest(preview: HarnessSetupProfile, draft: HarnessSetupProfile | null, recap: RecapSelections | null): HarnessSetupProfile {
  const projects = mergeRows(preview.projects, draft?.projects ?? [], (project, prior) => ({
    ...project,
    name: prior.name,
    category: prior.category,
    aliases: [...new Set([...project.aliases, ...prior.aliases])],
    enabled: recap && project.source === "recap_preset" ? project.enabled : prior.enabled,
  }), (project, prior) => Boolean(recap) && project.source === "recap_preset" && sameProject(project, prior));
  const guardrails = mergeRows(preview.guardrails, draft?.guardrails ?? [], (rule, prior) => ({
    ...rule,
    priority: prior.priority,
    enabled: recap && rule.sourceKind === "recap_preset" ? rule.enabled : prior.enabled,
  }), (rule, prior) => Boolean(recap) && rule.sourceKind === "recap_preset" && sameRule(rule, prior));
  return {
    ...preview,
    projects: projects.map((project) => recap?.confirmedProjects?.some((candidate) => candidate.confirmed !== false && sameProject(project, candidate))
      ? { ...project, enabled: true } : project),
    guardrails: guardrails.map((rule) => recap?.confirmedGuardrails?.some((candidate) => candidate.enabled !== false && sameRule(rule, candidate))
      ? { ...rule, enabled: true } : rule),
  };
}

function customId(prefix: string): string {
  return `${prefix}-${crypto.getRandomValues(new Uint32Array(4)).join("-")}`;
}

export function SetupWizardModal({ initialStep, maskPrivate, onClose, onSaved, saveSetupProfile }: SetupWizardModalProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const importedSelections = useRef<RecapSelections | null>(null);
  const [step, setStep] = useState(initialStep);
  const [harvest, setHarvest] = useState<HarnessSetupProfile | null>(null);
  const [draft, setDraft] = useState<HarnessSetupProfile | null>(null);
  const [busy, setBusy] = useState<"harvest" | "import" | "save" | null>("harvest");
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null);
  const [saved, setSaved] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [ruleLabel, setRuleLabel] = useState("");
  const [ruleKind, setRuleKind] = useState<SetupGuardrailKind>("phrase_watch");
  const [ruleMatch, setRuleMatch] = useState("");
  const [rulePriority, setRulePriority] = useState<Priority>("P1");
  const regexKind = ruleKind === "regex_prose" || ruleKind === "regex_cmd";

  useEffect(() => {
    const element = dialog.current;
    const returnFocus = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus();
    };
  }, []);

  useEffect(() => {
    content.current?.scrollTo(0, 0);
    heading.current?.focus();
  }, [step, saved]);

  useEffect(() => {
    let active = true;
    fetchSetupState(true).then(({ harvestPreview }) => {
      if (!active) return;
      setHarvest(harvestPreview);
      setDraft(harvestPreview);
    }).catch((error: unknown) => {
      if (active) setFeedback({ error: true, text: error instanceof Error ? error.message : "Local harvest failed." });
    }).finally(() => {
      if (active) setBusy(null);
    });
    return () => { active = false; };
  }, []);

  async function reloadHarvest() {
    const { harvestPreview } = await fetchSetupState(true);
    const recap = importedSelections.current;
    importedSelections.current = null;
    setHarvest(harvestPreview);
    setDraft((previous) => mergeHarvest(harvestPreview, previous, recap));
  }

  async function rerunHarvest() {
    if (busy) return;
    setBusy("harvest");
    setFeedback(null);
    try {
      await reloadHarvest();
      setFeedback({ text: "Local harvest updated." });
    } catch (error) {
      setFeedback({ error: true, text: error instanceof Error ? error.message : "Local harvest failed." });
    } finally {
      setBusy(null);
    }
  }

  async function importRecap(file: File) {
    if (busy) return;
    setBusy("import");
    setFeedback(null);
    let imported = false;
    try {
      const payload: unknown = JSON.parse(await file.text());
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || "filePath" in payload) {
        throw new Error("Choose a Chat Recap preset or report JSON object.");
      }
      const response = await fetch("/api/v1/recap-import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) throw new Error(result?.error || `Recap import failed (HTTP ${response.status}).`);
      imported = true;
      importedSelections.current = result.profile ?? {};
      await reloadHarvest();
      setFeedback({ text: "Chat Recap imported. Review its selections in Projects and Guardrails." });
    } catch (error) {
      setFeedback({
        error: true,
        text: imported
          ? "Chat Recap imported. Re-run Local Harvest to load its selections."
          : error instanceof SyntaxError ? "Choose a file containing valid JSON."
          : error instanceof Error ? error.message : "Chat Recap import failed.",
      });
    } finally {
      setBusy(null);
    }
  }

  function updateProjects(update: (projects: SetupProjectCandidate[]) => SetupProjectCandidate[]) {
    setDraft((profile) => profile && { ...profile, projects: update(profile.projects) });
  }

  function updateGuardrails(update: (rules: SetupGuardrailCandidate[]) => SetupGuardrailCandidate[]) {
    setDraft((profile) => profile && { ...profile, guardrails: update(profile.guardrails) });
  }

  function editProject(id: string, changes: Partial<SetupProjectCandidate>) {
    updateProjects((projects) => projects.map((project) => project.id === id ? { ...project, ...changes } : project));
  }

  function editGuardrail(id: string, changes: Partial<SetupGuardrailCandidate>) {
    updateGuardrails((rules) => rules.map((rule) => rule.id === id ? { ...rule, ...changes } : rule));
  }

  function addProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = projectName.trim();
    if (!name) return;
    const project: SetupProjectCandidate = {
      id: customId("custom-project"), name, aliases: [name], category: "other",
      sessionCount: 0, enabled: true, source: "user",
    };
    updateProjects((projects) => [project, ...projects]);
    setProjectName("");
  }

  function addGuardrail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const label = ruleLabel.trim();
    const match = ruleMatch.trim();
    if (!label || !match) return;
    const keywords = match.split(",").map((word) => word.trim()).filter(Boolean);
    if (regexKind) {
      try {
        new RegExp(match, "iu");
      } catch {
        setFeedback({ text: "Enter a valid regular expression.", error: true });
        return;
      }
    } else if (!keywords.length) {
      setFeedback({ text: "Enter at least one keyword.", error: true });
      return;
    }
    const rule: SetupGuardrailCandidate = {
      id: customId("custom-rule"),
      label,
      description: regexKind
        ? `Flag matching ${ruleKind === "regex_cmd" ? "shell commands" : "assistant prose"}.`
        : ruleKind === "config_watch" ? "Watch for edits to configuration and rule files." : "Watch for matching phrases.",
      kind: ruleKind,
      ...(regexKind ? { pattern: match } : { keywords }),
      sourceKind: "user",
      priority: rulePriority,
      enabled: true,
    };
    updateGuardrails((rules) => [rule, ...rules]);
    setRuleLabel("");
    setRuleMatch("");
    setFeedback(null);
  }

  async function save() {
    if (busy || !draft) return;
    if (draft.projects.some((project) => !project.name.trim())) {
      setStep(2);
      setFeedback({ error: true, text: "Enter a name for each project before saving." });
      return;
    }
    setBusy("save");
    setFeedback(null);
    try {
      const now = new Date().toISOString();
      const profile = await saveSetupProfile({
        ...draft,
        curationMode: "user_confirmed",
        completedAt: draft.completedAt ?? now,
        updatedAt: now,
        projects: draft.projects.map((project) => ({ ...project, name: project.name.trim() })),
      });
      setDraft(profile);
      setSaved(true);
      onSaved();
    } catch (error) {
      setFeedback({ error: true, text: error instanceof Error ? error.message : "Profile save failed." });
    } finally {
      setBusy(null);
    }
  }

  const detected = harvest?.runtimes.filter((runtime) => runtime.detected) ?? [];
  const close = () => { if (busy !== "save") onClose(); };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="setup-title"
      onCancel={(event) => { event.preventDefault(); close(); }}
      onClick={(event) => { if (event.target === event.currentTarget) close(); }}
      className="fixed inset-0 m-auto max-h-none w-[calc(100%-1.5rem)] max-w-[46rem] overflow-visible border-0 bg-transparent p-0 text-zinc-100 backdrop:bg-black/75"
    >
      <div className="flex max-h-[calc(100dvh-1.5rem)] min-w-0 flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#0e0e11] shadow-2xl shadow-black/70">
        <header className="flex min-w-0 items-start justify-between gap-2 border-b border-white/[0.08] px-4 py-3 sm:px-6">
          <div className="min-w-0 space-y-1">
            {!saved && <p className="font-mono text-[11px] tabular-nums text-zinc-400">Step {step} of 3 · {step === 1 ? "Pass 1 · Harvest" : "Pass 2 · Curation"}</p>}
            <h2 id="setup-title" ref={heading} tabIndex={-1} className="text-lg font-semibold tracking-tight outline-none sm:text-xl">
              {saved ? "Profile activated" : STEPS[step - 1]}
            </h2>
          </div>
          <button type="button" aria-label="Close setup" onClick={close} disabled={busy === "save"} className={`${BUTTON} shrink-0 px-0`}>
            <X aria-hidden="true" className="size-4" />
          </button>
        </header>

        <div ref={content} aria-busy={busy !== null} className="min-h-0 min-w-0 grow space-y-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6">
          {!saved && maskPrivate && <p className="text-xs text-zinc-400">Screen-Share Mask is hiding setup details.</p>}
          {saved && draft ? (
            <div role="status" className="flex items-start gap-3 rounded-lg border border-emerald-400/20 bg-emerald-400/[0.06] p-4">
              <Check aria-hidden="true" className="size-5 shrink-0 text-emerald-300" />
              <p className="text-sm leading-relaxed text-emerald-100">
                Your live profile is active with <span className="font-mono tabular-nums">{draft.projects.filter((project) => project.enabled).length}</span> tracked projects and <span className="font-mono tabular-nums">{draft.guardrails.filter((rule) => rule.enabled).length}</span> active guardrails.
              </p>
            </div>
          ) : step === 1 ? (
            <>
              {harvest ? (
                <>
                  <dl className="grid grid-cols-3 gap-px overflow-hidden rounded-lg border border-white/[0.08] bg-white/[0.08]">
                    {[
                      [harvest.projects.length, "Workspaces found"],
                      [harvest.guardrails.filter((rule) => rule.sourceKind === "rule_file").length, "Guardrails mined from rule files"],
                      [detected.length, "Runtimes detected"],
                    ].map(([count, label]) => (
                      <div key={label} className="flex min-w-0 flex-col-reverse gap-1 bg-[#08080a] p-2.5 sm:p-3.5">
                        <dt className="text-[11px] leading-snug text-zinc-400">{label}</dt>
                        <dd className="font-mono text-xl font-semibold tabular-nums">{count}</dd>
                      </div>
                    ))}
                  </dl>
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold text-zinc-200">Local rule files scanned</h3>
                    {harvest.ruleFilesScanned.length ? (
                      <ul className="flex min-w-0 flex-wrap gap-1.5">
                        {harvest.ruleFilesScanned.map((file, index) => <li key={file} className={PILL}>{maskPrivate ? `Rule file ${index + 1}` : file}</li>)}
                      </ul>
                    ) : <p className="text-xs text-zinc-400">No local rule files found.</p>}
                  </div>
                  {detected.length > 0 && (
                    <ul aria-label="Detected runtimes" className="flex min-w-0 flex-wrap gap-1.5">
                      {detected.map((runtime) => <li key={runtime.runtime} className={PILL}>{runtime.label} · {runtime.sessionCount} sessions</li>)}
                    </ul>
                  )}
                </>
              ) : busy === "harvest" ? <p role="status" className="text-sm text-zinc-400">Scanning local sessions and rule files...</p> : null}
              <button type="button" disabled={busy !== null} onClick={() => void rerunHarvest()} className={BUTTON}>
                <RefreshCw aria-hidden="true" className={`size-3.5 ${busy === "harvest" ? "motion-safe:animate-spin" : ""}`} />
                Re-run Local Harvest
              </button>
              <input
                ref={filePicker}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void importRecap(file);
                }}
              />
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => filePicker.current?.click()}
                onDragOver={(event) => { event.preventDefault(); if (!busy) setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  const file = event.dataTransfer.files[0];
                  if (file) void importRecap(file);
                }}
                className={`${BUTTON} min-h-16 w-full min-w-0 border-dashed text-center ${dragging ? "border-emerald-300 bg-emerald-400/10" : ""}`}
              >
                <Upload aria-hidden="true" className="size-4 shrink-0 text-emerald-300" />
                <span className="min-w-0 break-words">{busy === "import" ? "Importing Chat Recap..." : "Import harness-preset.json from Chat Recap"}</span>
              </button>
            </>
          ) : !draft ? (
            busy ? <p role="status" className="text-sm text-zinc-400">Loading setup candidates...</p> : (
              <button type="button" onClick={() => void rerunHarvest()} className={BUTTON}>Re-run Local Harvest</button>
            )
          ) : step === 2 ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-mono text-xs tabular-nums text-zinc-400">{draft.projects.filter((project) => project.enabled).length} of {draft.projects.length} tracked</p>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={BUTTON} onClick={() => updateProjects((projects) => projects.map((project) => ({ ...project, enabled: true })))}>Select All</button>
                  <button type="button" className={BUTTON} onClick={() => updateProjects((projects) => projects.map((project) => project.sessionCount < 2 ? { ...project, enabled: false } : project))}>Hide Noise (&lt;2 sessions)</button>
                </div>
              </div>
              {!maskPrivate && (
                <form onSubmit={addProject} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-2">
                  <input className={FIELD} aria-label="New project name" placeholder="Project name" value={projectName} onChange={(event) => setProjectName(event.target.value)} />
                  <button className={BUTTON} type="submit" disabled={!projectName.trim()}>Add Project</button>
                </form>
              )}
              {draft.projects.length ? (
                <ul className="divide-y divide-white/[0.08] rounded-lg border border-white/[0.08]">
                  {draft.projects.map((project, index) => {
                    const name = maskPrivate ? `Project ${index + 1}` : project.name.trim() || `Project ${index + 1}`;
                    return (
                      <li key={project.id} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-2 p-2.5 sm:grid-cols-[auto_minmax(0,1fr)_9rem] sm:p-3">
                        <label className={`flex size-11 cursor-pointer items-center justify-center rounded-md hover:bg-white/[0.05] ${FOCUS}`}>
                          <input type="checkbox" aria-label={`Track ${name}`} checked={project.enabled} onChange={(event) => editProject(project.id, { enabled: event.target.checked })} className="size-4 accent-emerald-300" />
                        </label>
                        <div className="min-w-0 space-y-2">
                          {maskPrivate ? <p className="flex min-h-11 items-center text-sm">{name}</p> : (
                            <input className={FIELD} aria-label={`Project ${index + 1} name`} value={project.name} onChange={(event) => {
                              const value = event.target.value;
                              editProject(project.id, { name: value });
                            }} onBlur={() => {
                              const original = harvest?.projects.find((row) => row.id === project.id)?.name;
                              if (original && original !== project.name && !project.aliases.includes(original)) {
                                editProject(project.id, { aliases: [...project.aliases, original] });
                              }
                            }} />
                          )}
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className={PILL}>{SOURCES[project.source]}</span>
                            <span className="font-mono text-[11px] tabular-nums text-zinc-400">{project.sessionCount} {project.sessionCount === 1 ? "session" : "sessions"}</span>
                          </div>
                          {!maskPrivate && project.aliases.length > 0 && (
                            <p title={project.aliases.join(", ")} className="line-clamp-2 font-mono text-[10px] tabular-nums text-zinc-400 [overflow-wrap:anywhere]">
                              Aliases · {project.aliases.slice(0, 3).join(", ")}{project.aliases.length > 3 ? ` +${project.aliases.length - 3}` : ""}
                            </p>
                          )}
                        </div>
                        <select className={`${FIELD} col-start-2 sm:col-start-auto`} aria-label={`Category for ${name}`} value={project.category} onChange={(event) => editProject(project.id, { category: event.target.value as SetupProjectCategory })}>
                          {Object.entries(CATEGORIES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                        </select>
                      </li>
                    );
                  })}
                </ul>
              ) : <p className="text-xs text-zinc-400">No projects discovered. Add a project by name.</p>}
            </>
          ) : (
            <>
              <p className="font-mono text-xs tabular-nums text-zinc-400">{draft.guardrails.filter((rule) => rule.enabled).length} of {draft.guardrails.length} active</p>
              {!maskPrivate && (
                <form onSubmit={addGuardrail} className="min-w-0 space-y-2 rounded-lg border border-white/[0.08] p-2.5 sm:p-3">
                  <h3 className="text-xs font-semibold text-zinc-200">Add Custom Guardrail</h3>
                  <div className="grid min-w-0 grid-cols-[5.5rem_minmax(0,1fr)] gap-2 sm:grid-cols-[minmax(0,1fr)_5.5rem_minmax(0,1fr)_4rem_auto]">
                    <input className={`${FIELD} col-span-2 sm:col-span-1`} aria-label="Guardrail label" placeholder="Guardrail label" value={ruleLabel} onChange={(event) => setRuleLabel(event.target.value)} />
                    <select className={FIELD} aria-label="Guardrail kind" value={ruleKind} onChange={(event) => setRuleKind(event.target.value as SetupGuardrailKind)}>
                      {Object.entries(KINDS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                    <input className={FIELD} aria-label={regexKind ? "Regular expression" : "Comma-separated keywords"} placeholder={regexKind ? "Regular expression" : "Keywords, separated by commas"} value={ruleMatch} onChange={(event) => setRuleMatch(event.target.value)} />
                    <PrioritySelect label="New guardrail priority" value={rulePriority} onChange={setRulePriority} />
                    <button className={BUTTON} type="submit" disabled={!ruleLabel.trim() || !ruleMatch.trim()}>Add Guardrail</button>
                  </div>
                </form>
              )}
              {draft.guardrails.length ? (
                <ul className="divide-y divide-white/[0.08] rounded-lg border border-white/[0.08]">
                  {draft.guardrails.map((rule, index) => {
                    const label = maskPrivate ? `Guardrail ${index + 1}` : rule.label;
                    return (
                      <li key={rule.id} className="flex min-w-0 flex-wrap items-start justify-between gap-2 p-2.5 sm:flex-nowrap sm:p-3">
                        <div className="min-w-0 flex-1 basis-full space-y-1.5 sm:basis-0">
                          <h3 className="text-sm font-medium [overflow-wrap:anywhere]">{label}</h3>
                          {!maskPrivate && <p className="text-xs leading-relaxed text-zinc-400 [overflow-wrap:anywhere]">{rule.description}</p>}
                          <div className="flex min-w-0 flex-wrap gap-1.5">
                            <span className={PILL}>{KINDS[rule.kind]}</span>
                            {rule.sourceFile && !maskPrivate && <span className={PILL}>{rule.sourceFile}</span>}
                            {!rule.sourceFile && <span className={PILL}>{rule.sourceKind === "recap_preset" ? "Chat Recap" : rule.sourceKind === "user" ? "Custom" : "Local"}</span>}
                          </div>
                        </div>
                        <div className="flex min-w-0 shrink-0 items-center gap-2">
                          <button type="button" role="switch" aria-checked={rule.enabled} aria-label={label} className={`${BUTTON} min-w-[5.5rem] justify-start`} onClick={() => editGuardrail(rule.id, { enabled: !rule.enabled })}>
                            <span aria-hidden="true" className={`relative h-3.5 w-6 shrink-0 rounded-full ${rule.enabled ? "bg-emerald-300/30" : "bg-white/[0.12]"}`}>
                              <span className={`absolute top-0.5 size-2.5 rounded-full ${rule.enabled ? "right-0.5 bg-emerald-300" : "left-0.5 bg-zinc-400"}`} />
                            </span>
                            {rule.enabled ? "Active" : "Off"}
                          </button>
                          <PrioritySelect label={`Priority for ${label}`} value={rule.priority} onChange={(priority) => editGuardrail(rule.id, { priority })} />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : <p className="text-xs text-zinc-400">No guardrails discovered. Add a guardrail to start monitoring.</p>}
            </>
          )}
        </div>

        <footer className="shrink-0 space-y-2 border-t border-white/[0.08] px-4 py-3 sm:px-6">
          {feedback && (
            <p role={feedback.error ? "alert" : "status"} className={`text-xs [overflow-wrap:anywhere] ${feedback.error ? "text-red-300" : "text-emerald-300"}`}>
              {maskPrivate && feedback.error ? "Setup needs attention. Try again or turn off Screen-Share Mask to view the details." : feedback.text}
            </p>
          )}
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            {!saved && step > 1 && (
              <button type="button" onClick={() => { setStep(step === 3 ? 2 : 1); setFeedback(null); }} disabled={busy !== null} className={BUTTON}>
                <ChevronLeft aria-hidden="true" className="size-4" /> Back
              </button>
            )}
            {saved ? (
              <button type="button" className={`${PRIMARY} ml-auto`} onClick={close}>Done</button>
            ) : step < 3 ? (
              <button type="button" className={`${PRIMARY} ml-auto`} disabled={!draft || busy !== null} onClick={() => { setStep(step === 1 ? 2 : 3); setFeedback(null); }}>
                Next <ChevronRight aria-hidden="true" className="size-4" />
              </button>
            ) : (
              <button type="button" className={`${PRIMARY} ml-auto`} disabled={!draft || busy !== null} onClick={() => void save()}>
                {busy === "save" ? "Saving..." : "Save & Activate Profile"}
              </button>
            )}
          </div>
        </footer>
      </div>
    </dialog>
  );
}

function PrioritySelect({ label, value, onChange }: {
  label: string;
  value: Priority;
  onChange: (priority: Priority) => void;
}) {
  return (
    <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value as Priority)} className={`${FIELD} w-auto font-mono tabular-nums`}>
      {PRIORITIES.map((priority) => <option key={priority} value={priority}>{priority}</option>)}
    </select>
  );
}
