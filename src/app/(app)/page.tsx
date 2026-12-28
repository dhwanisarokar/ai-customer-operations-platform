import { auth } from "@clerk/nextjs/server";
import type { Metadata } from "next";
import { LandingPage } from "@/features/marketing/components/landing-page";
import { indexPublicSite, site } from "@/lib/site";

export const metadata: Metadata = {
  alternates: { canonical: site.url },
  robots: { index: indexPublicSite, follow: indexPublicSite },
  openGraph: {
    type: "website",
    url: site.url,
    siteName: site.name,
    title: site.name,
    description: site.description,
    images: [{ url: "/opengraph-image", width: 1200, height: 630, alt: site.name }],
  },
};

export default async function HomePage() {
  const { userId } = await auth();

  return <LandingPage signedIn={Boolean(userId)} />;
}
