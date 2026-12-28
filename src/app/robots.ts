import type { MetadataRoute } from "next";
import { indexPublicSite, site } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  if (!indexPublicSite) return { rules: { userAgent: "*", disallow: "/" } };
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/dashboard", "/portal", "/sign-in", "/sign-up", "/widget/", "/api/"],
    },
    sitemap: `${site.url}/sitemap.xml`,
  };
}
