import type { MetadataRoute } from "next";
import { indexPublicSite, site } from "@/lib/site";

export default function sitemap(): MetadataRoute.Sitemap {
  return indexPublicSite ? [{ url: site.url }] : [];
}
