// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TimeZoneSync } from "@/components/time-zone-sync";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const jar = vi.hoisted(() => ({ cookies: {} as Record<string, string>, env: undefined as string | undefined }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (n: string) => (jar.cookies[n] === undefined ? undefined : { value: jar.cookies[n] }) }), headers: async () => ({ get: () => null }) }));

import { getTimeZone } from "@/i18n/server";

describe("getTimeZone", () => {
  beforeEach(() => {
    jar.cookies = {};
    delete process.env.QUINE_TIMEZONE;
  });
  it("Cookie > QUINE_TIMEZONE > UTC", async () => {
    expect(await getTimeZone()).toEqual({ timeZone: "UTC", isFallbackUtc: true });
    process.env.QUINE_TIMEZONE = "Asia/Tokyo";
    expect(await getTimeZone()).toEqual({ timeZone: "Asia/Tokyo", isFallbackUtc: false });
    jar.cookies["quine-tz"] = "Europe/Berlin";
    expect(await getTimeZone()).toEqual({ timeZone: "Europe/Berlin", isFallbackUtc: false });
  });
  it("ungültiges Cookie wird übergangen", async () => {
    jar.cookies["quine-tz"] = "Mars/Olympus";
    process.env.QUINE_TIMEZONE = "Asia/Tokyo";
    expect(await getTimeZone()).toEqual({ timeZone: "Asia/Tokyo", isFallbackUtc: false });
    delete process.env.QUINE_TIMEZONE;
    expect((await getTimeZone()).isFallbackUtc).toBe(true);
  });
});

describe("TimeZoneSync", () => {
  let container: HTMLDivElement;
  const browserZone = (zone: string) => vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone: zone } as Intl.ResolvedDateTimeFormatOptions);
  const mount = async (current: string) => {
    const root = createRoot(container);
    await act(async () => root.render(<TimeZoneSync current={current} />));
    return root;
  };
  beforeEach(() => {
    refresh.mockClear();
    window.sessionStorage.clear();
    document.cookie = "quine-tz=; path=/; max-age=0";
    container = document.createElement("div");
    document.body.append(container);
  });
  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  it("setzt das Cookie und lädt genau einmal neu", async () => {
    browserZone("Europe/Berlin");
    const root = await mount("UTC");
    expect(document.cookie).toContain("quine-tz=Europe%2FBerlin");
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<TimeZoneSync current="UTC" />));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("kein Refresh bei gleicher Zone", async () => {
    browserZone("Europe/Berlin");
    await mount("Europe/Berlin");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("Browser in UTC: setzt das Cookie auch beim UTC-Rückfall (dann ohne Kennzeichnung)", async () => {
    browserZone("UTC");
    const root = createRoot(container);
    await act(async () => root.render(<TimeZoneSync current="UTC" isFallback />));
    expect(document.cookie).toContain("quine-tz=UTC");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("keine Schleife, wenn sessionStorage nicht geht", async () => {
    browserZone("Europe/Berlin");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("gesperrt");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("gesperrt");
    });
    const root = await mount("UTC");
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    await mount("UTC"); // Cookie steht schon, Server rendert aber noch UTC => kein weiterer Refresh
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
