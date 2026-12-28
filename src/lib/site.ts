export const site = {
  url: "https://ai-customer-operations-platform-two.vercel.app",
  name: "AI Customer Operations Platform",
  description:
    "Manage email, web chat, and customer support in one workspace with knowledge-grounded AI assistance, team collaboration, and automation.",
} as const;

// Preview deployments and local development should never compete with the public site in search.
export const indexPublicSite =
  process.env.NODE_ENV === "production" && process.env.VERCEL_ENV !== "preview";
