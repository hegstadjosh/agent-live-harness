import {
  CockpitWorkspace,
  type CockpitViewId,
} from "@/components/cockpit/CockpitWorkspace";

const VALID_VIEWS = new Set<CockpitViewId>([
  "triage",
  "swarm",
  "steering",
  "runtimes",
  "wallboard",
]);

export default async function LiveCockpitPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; mode?: string; session?: string }>;
}) {
  const sp = await searchParams;
  const rawView = sp.view ?? sp.mode;
  const initialView =
    rawView && VALID_VIEWS.has(rawView as CockpitViewId)
      ? (rawView as CockpitViewId)
      : "triage";

  const initialSessionId =
    typeof sp.session === "string" && sp.session.trim()
      ? sp.session.trim()
      : null;

  return (
    <CockpitWorkspace
      initialView={initialView}
      initialSessionId={initialSessionId}
    />
  );
}
