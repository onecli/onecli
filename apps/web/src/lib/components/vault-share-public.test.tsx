// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VaultShare } from "@/private-fallback/vault-share";

describe("a vault's Share button, in a build without the private folder", () => {
  it("is not drawn: a vault there has one person", () => {
    const { container } = render(<VaultShare vaultId="v1" vaultName="Ops" />);
    expect(container).toBeEmptyDOMElement();
  });
});
