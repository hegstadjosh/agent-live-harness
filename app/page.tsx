import { SiteFooter, SiteHeader } from "@/components/chrome/SiteChrome";
import { LandingPage } from "@/components/landing/LandingPage";

export default function HomePage() {
  return (
    <div className="min-h-screen flex flex-col bg-[#09090b]">
      <SiteHeader currentPath="/" />
      <main className="flex-1 min-w-0">
        <LandingPage />
      </main>
      <SiteFooter />
    </div>
  );
}
