import { SiteFooter, SiteHeader } from "@/components/chrome/SiteChrome";
import { DocsPage } from "@/components/docs/DocsPage";

export default function DocsRoutePage() {
  return (
    <div className="min-h-screen flex flex-col bg-[#09090b]">
      <SiteHeader currentPath="/docs" />
      <main className="flex-1 min-w-0">
        <DocsPage />
      </main>
      <SiteFooter />
    </div>
  );
}
