import { describe, expect, it } from "vitest";
import { checkNetwork, nonPublicReason, parseIPv4Loose, quineHostsOf } from "../src/mcp-network.js";

describe("Adressprüfung für MCP-Server", () => {
  it.each([
    "localhost", "foo.localhost", "127.0.0.1", "127.255.0.9", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0",
    "100.64.0.1", "[::1]", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "metadata.google.internal", "db.internal", "intranet", "printer.local",
    // Schreibweisen
    "2130706433", "0x7f000001", "0x7f.1", "017700000001", "127.1", "0177.0.0.1", "10.1", "3232235777", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "[::ffff:192.168.0.1]", "::127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "0:0:0:0:0:0:0:1", "LOCALHOST.",
  ])("abgewiesen: %s", (host) => {
    expect(nonPublicReason(host)).toBeDefined();
  });

  it.each(["api.github.com", "mcp.context7.com", "example.org", "8.8.8.8", "172.32.0.1", "1password.com", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("öffentlich: %s", (host) => {
    expect(nonPublicReason(host)).toBeUndefined();
  });

  it("der Quine-Server selbst", () => {
    const hosts = quineHostsOf("https://quine.example.org", "quine-host");
    expect(nonPublicReason("quine.example.org", hosts)).toMatch(/Quine-Server/);
    expect(nonPublicReason("Quine-Host.", hosts)).toMatch(/Quine-Server/);
    expect(nonPublicReason("api.github.com", hosts)).toBeUndefined();
    expect(quineHostsOf(undefined, "0.0.0.0")).toEqual([]);
  });

  it("mit interner Markierung durch den Admin erlaubt", () => {
    expect(checkNetwork(["10.0.0.5", "localhost"], { internal: false })).toHaveLength(2);
    expect(checkNetwork(["wiki.corp"], { internal: true })).toEqual([]);
    expect(checkNetwork(["10.0.0.5", "localhost", "wiki", "8.8.8.8"], { internal: true })).toHaveLength(4);
    expect(checkNetwork(["quine.example.org"], { internal: true, quineHosts: ["quine.example.org"] })).toEqual([]);
    expect(checkNetwork(["quine.example.org"], { internal: false, quineHosts: ["quine.example.org"] })).toHaveLength(1);
  });

  it("Platzhalter nur für öffentliche Domains", () => {
    expect(checkNetwork(["*.example.org"], { internal: false })).toEqual([]);
    for (const bad of ["*", "*.com.*", "a.*.b", "*.localhost", "*.10.0.0.1", "*.internal", "*"]) expect(checkNetwork([bad], { internal: true }), bad).not.toEqual([]);
    expect(checkNetwork(["*.example.org"], { internal: true })).toEqual([]);
  });

  it("IPv4 lose geparst", () => {
    expect(parseIPv4Loose("0x7f.0.0.1")).toEqual([127, 0, 0, 1]);
    expect(parseIPv4Loose("2130706433")).toEqual([127, 0, 0, 1]);
    expect(parseIPv4Loose("256.1.1.1")).toBeUndefined();
    expect(parseIPv4Loose("a.b")).toBeUndefined();
  });
});
