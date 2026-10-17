import test from "node:test";
import assert from "node:assert/strict";
import { authServerMetadataUrl, grantAudience } from "../lib/buyer-link.mjs";

test("should_put_well_known_between_host_and_path_when_the_issuer_has_a_path", () => {
  const cases = [
    { input: "https://accounts.shop.app", output: "https://accounts.shop.app/.well-known/oauth-authorization-server" },
    { input: "https://api.shopify.com/", output: "https://api.shopify.com/.well-known/oauth-authorization-server" },
    {
      // ストアの認可サーバー。末尾に足した https://shopify.com/authentication/123/.well-known/... は 404 になる
      input: "https://shopify.com/authentication/123",
      output: "https://shopify.com/.well-known/oauth-authorization-server/authentication/123",
    },
  ];

  for (const { input, output } of cases) assert.equal(authServerMetadataUrl(input), output);
});

test("should_use_the_store_domain_as_audience_only_when_the_issuer_is_path_scoped", () => {
  const cases = [
    { resource: "https://catalog.shopify.com", issuer: "https://api.shopify.com", output: "api.shopify.com" },
    { resource: "https://my-store.myshopify.com", issuer: "https://shopify.com/authentication/123", output: "my-store.myshopify.com" },
  ];

  for (const { resource, issuer, output } of cases) assert.equal(grantAudience(resource, issuer), output);
});
