import { createClerkClient } from "@clerk/backend";
import { clerk, clerkSetup } from "@clerk/testing/playwright";
import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "dotenv";
import { Client } from "pg";

test("signed-out requests cannot read the held email queue", async ({ request }) => {
  const response = await request.get("/api/email-held", { maxRedirects: 0 });
  expect(response.status()).toBe(401);
});

test("reviewer can trace a converted email to its conversation and customer", async ({
  page,
  baseURL,
}) => {
  const keys = parse(readFileSync(".env"));
  const secretKey = keys.CLERK_SECRET_KEY;
  const publishableKey = keys.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  if (
    !secretKey?.startsWith("sk_test_") ||
    !publishableKey?.startsWith("pk_test_") ||
    baseURL !== "http://localhost:3187"
  )
    throw new Error("Development sandbox only");
  process.env.CLERK_SECRET_KEY = secretKey;
  const api = createClerkClient({ secretKey, publishableKey });
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const fixture = await db.query(
      `SELECT h."organizationId",h."linkedConversationId",h."linkedCustomerId"
      FROM email_held_messages h JOIN organizations o ON o.id=h."organizationId"
      WHERE o.slug=$1 AND h.status='CONVERTED' AND h.subject LIKE 'Sandbox Test 001%' AND h.body LIKE '%TEST-1001%'`,
      ["resend-sandbox-urkiorexio"],
    );
    expect(fixture.rowCount, "Expected one converted sandbox Test 001").toBe(1);
    const { organizationId, linkedConversationId, linkedCustomerId } = fixture.rows[0];
    await clerkSetup({ secretKey, publishableKey, dotenv: false });
    await page.goto("/");
    await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
    const id = randomUUID();
    const emailAddress = "review-" + id + "+clerk_test@example.com";
    const account = await api.users.createUser({
      emailAddress: [emailAddress],
      skipPasswordRequirement: true,
      firstName: "Sandbox",
      lastName: "Reviewer",
    });
    let clerkOrgId: string | undefined;
    try {
      console.log("Created temporary development user");
      const org = await api.organizations.createOrganization({
        name: "Sandbox Walkthrough " + id.slice(0, 8),
        createdBy: account.id,
      });
      clerkOrgId = org.id;
      console.log("Created temporary Clerk organization");
      await db.query(
        `WITH reviewer AS (
        INSERT INTO users (id,"authProviderId",email,name,"updatedAt") VALUES ($1,$2,$3,'Browser Reviewer',now()) RETURNING id
      ) INSERT INTO memberships (id,"userId","organizationId",role,"updatedAt") SELECT $4,id,$5,'ADMIN',now() FROM reviewer`,
        [id, account.id, emailAddress, randomUUID(), organizationId],
      );
      await test.step("Sign in with Clerk", async () => {
        await clerk.signIn({ page, emailAddress });
        await page.goto("/dashboard");
        await expect(page.getByRole("heading", { name: "Overview", exact: true })).toBeVisible();
      });
      await test.step("Explore dashboard analytics and mobile navigation", async () => {
        const main = page.getByRole("main");
        await expect(main.getByRole("heading", { name: "Recent conversations" })).toBeVisible();
        await expect(
          page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Overview" }),
        ).toHaveAttribute("aria-current", "page");
        await main.getByRole("button", { name: "30 days" }).click();
        await expect(main.getByText(/New conversations .* Last 30 days/)).toBeVisible();
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(page.getByRole("button", { name: "Open menu" })).toBeVisible();
        expect(await main.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await page.getByRole("button", { name: "Open menu" }).click();
        const panel = page.getByRole("dialog", { name: "Workspace navigation" });
        await expect(panel).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(panel).toBeHidden();
        await page.getByRole("button", { name: "Open menu" }).click();
        await panel.getByRole("link", { name: "Team", exact: true }).click();
        await expect(page.getByRole("heading", { name: "Team", exact: true })).toBeVisible();
        await expect(panel).toBeHidden();
        await page.setViewportSize({ width: 1280, height: 850 });
        await page
          .getByRole("navigation", { name: "Main" })
          .getByRole("link", { name: "Overview" })
          .click();
        await main.getByRole("link", { name: /^[\d,]+ Open$/ }).click();
        await expect(page.getByRole("heading", { name: "Inbox", exact: true })).toBeVisible();
      });
      await test.step("Inspect the converted email and audit history", async () => {
        await page.getByRole("link", { name: "Held email", exact: true }).click();
        await page.getByLabel("Filter held email").selectOption("CONVERTED");
        await page.getByRole("button", { name: /Sandbox Test 001/ }).click();
        await expect(page.getByText(/TEST-1001/).first()).toBeVisible();
        await page.getByText("Review history (2)").click();
        await expect(
          page.locator("details p").filter({ hasText: /classify legitimate/i }),
        ).toBeVisible();
        await expect(
          page.locator("details p").filter({ hasText: /convert legitimate/i }),
        ).toBeVisible();
        await expect(page.getByLabel("Review action")).toHaveCount(0);
      });
      await test.step("Follow the linked inbox conversation and customer", async () => {
        await page.getByRole("link", { name: "Open conversation" }).click();
        await expect(page).toHaveURL(baseURL + "/dashboard/inbox?c=" + linkedConversationId);
        await expect(page.getByText(/TEST-1001/).last()).toBeVisible();
        await page
          .locator('a[href="/dashboard/customers/' + linkedCustomerId + '"]')
          .first()
          .click();
        await expect(page).toHaveURL(baseURL + "/dashboard/customers/" + linkedCustomerId);
        await expect(
          page.getByRole("heading", { name: "Sandbox Customer 001", exact: true }),
        ).toBeVisible();
      });
    } finally {
      try {
        try {
          if (clerkOrgId) {
            await api.organizations.deleteOrganization(clerkOrgId);
            console.log("Removed temporary Clerk organization");
          }
        } finally {
          await api.users.deleteUser(account.id);
          console.log("Removed temporary Clerk user");
        }
      } finally {
        await db.query('DELETE FROM users WHERE id=$1 AND "authProviderId"=$2 AND email=$3', [
          id,
          account.id,
          emailAddress,
        ]);
        console.log("Cleaned up sandbox membership");
      }
    }
  } finally {
    await db.end();
  }
});
