// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../../src/app/engine", async () => (await import("./engine-mock")).engineMock);

import App from "../../../src/app/App";
import { resetAcousticReceiveForTests } from "../../../src/app/receive-service";
import { useAppStore } from "../../../src/app/store";
import { engineMock, installClipboardMock, resetEngineMock } from "./engine-mock";

beforeEach(async () => {
  await resetAcousticReceiveForTests();
  resetEngineMock();
  installClipboardMock();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("optical mode in minimalist 2-tab UI", () => {
  it("hides QR canvas until send is triggered, then displays active QR & progress", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("tab-send"));
    await user.click(screen.getByTestId("channel-optical"));

    expect(screen.queryByTestId("qr-canvas")).toBeNull();

    await user.type(screen.getByTestId("send-textarea"), "optical transfer message");
    await user.click(screen.getByTestId("btn-send"));

    await waitFor(() => expect(engineMock.preparePayload).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(engineMock.startOpticalSend).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("qr-canvas")).toBeInTheDocument();
    expect(await screen.findByTestId("btn-stop")).toBeInTheDocument();
    expect(screen.getByTestId("send-progress")).toBeInTheDocument();
  });

  it("runs optical loopback self-test from collapsed diagnostics in settings", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("settings-button"));
    const diagnostics = screen.getByTestId("advanced-diagnostics");
    await user.click(diagnostics.querySelector("summary")!);
    await user.click(screen.getByTestId("btn-optical-loopback"));

    await waitFor(() =>
      expect(screen.getByTestId("optical-loopback-result")).toHaveTextContent("PASS"),
    );
    expect(engineMock.runOpticalLoopback).toHaveBeenCalledTimes(1);
  });

  it("shows the camera viewfinder and starts optical scanning on receive tab", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("receive-mode-optical"));

    const video = await screen.findByTestId("camera-video");
    expect(video).toBeInTheDocument();
    expect(screen.getByTestId("light-progress")).toBeInTheDocument();

    await user.click(screen.getByTestId("btn-light-listen"));
    await waitFor(() => expect(engineMock.startOpticalReceive).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("btn-light-stop")).toBeInTheDocument();
  });

  it("defaults <= 4 MB images to lossless original and requires explicit confirmation for > 4 MB lossy compression", async () => {
    const user = userEvent.setup();
    const fastBytes = new Uint8Array(64_000);
    engineMock.compressImageFile.mockResolvedValueOnce({
      data: fastBytes,
      name: "photo.webp",
      mime: "image/webp",
      originalSize: 1_800_000,
      size: fastBytes.byteLength,
      compressed: true,
    });

    const { container } = render(<App />);
    await user.click(screen.getByTestId("tab-send"));

    const imgInput = container.querySelector('input[accept="image/*"]') as HTMLInputElement;
    expect(imgInput).not.toBeNull();

    // 1. <= 4 MB image defaults to 100% lossless original
    const originalBytes = new Uint8Array(200_000);
    originalBytes[0] = 0xde;
    originalBytes[1] = 0xad;
    const smallPhoto = new File([originalBytes], "photo.jpg", { type: "image/jpeg" });
    Object.defineProperty(smallPhoto, "size", { value: 1_800_000 });
    smallPhoto.arrayBuffer = vi.fn(async () => originalBytes.buffer);
    await user.upload(imgInput, smallPhoto);

    expect(await screen.findByTestId("img-mode-original")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("img-mode-fast")).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByTestId("lossy-notice")).toBeNull();
    expect(screen.getByTestId("btn-send")).not.toBeDisabled();

    // Explicit opt-in to lossy compression shows transparent notice
    await user.click(screen.getByTestId("img-mode-fast"));
    expect(screen.getByTestId("img-mode-fast")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("lossy-notice")).toHaveTextContent(
      "已选压缩加速：将缩小尺寸并降低画质以加快传输",
    );

    // Switch back to lossless original and verify preparePayload receives raw original bytes
    await user.click(screen.getByTestId("img-mode-original"));
    expect(screen.queryByTestId("lossy-notice")).toBeNull();
    await user.click(screen.getByTestId("btn-send"));
    await waitFor(() => expect(engineMock.preparePayload).toHaveBeenCalledTimes(1));
    expect(engineMock.preparePayload).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "image",
        name: "photo.jpg",
        data: originalBytes,
      }),
      expect.any(Object),
    );
    await user.click(await screen.findByTestId("btn-stop"));

    // 2. > 4 MB image disables btn-send until user explicitly confirms lossy compression
    engineMock.compressImageFile.mockResolvedValueOnce({
      data: new Uint8Array(72_000),
      name: "huge.webp",
      mime: "image/webp",
      originalSize: 6_500_000,
      size: 72_000,
      compressed: true,
    });
    const largeBytes = new Uint8Array(1024);
    const largePhoto = new File([largeBytes], "huge.jpg", { type: "image/jpeg" });
    Object.defineProperty(largePhoto, "size", { value: 6_500_000 });
    largePhoto.arrayBuffer = vi.fn(async () => largeBytes.buffer);
    const imgInputAfter = container.querySelector('input[accept="image/*"]') as HTMLInputElement;
    await user.upload(imgInputAfter, largePhoto);

    const confirmBtn = await screen.findByTestId("btn-confirm-lossy");
    expect(confirmBtn).toHaveTextContent("确认改为压缩图发送");
    expect(screen.getByTestId("btn-send")).toBeDisabled();

    await user.click(confirmBtn);
    expect(await screen.findByTestId("lossy-notice")).toHaveTextContent("已确认使用压缩图发送（有损");
    expect(screen.getByTestId("btn-send")).not.toBeDisabled();
  });

  it("keeps SVG vector images strictly lossless without invoking raster compression", async () => {
    const user = userEvent.setup();
    const { container } = render(<App />);
    await user.click(screen.getByTestId("tab-send"));

    const imgInput = container.querySelector('input[accept="image/*"]') as HTMLInputElement;
    const svgText = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';
    const svgBytes = new TextEncoder().encode(svgText);
    const svgFile = new File([svgBytes], "logo.svg", { type: "image/svg+xml" });
    svgFile.arrayBuffer = vi.fn(async () => svgBytes.buffer);

    await user.upload(imgInput, svgFile);

    expect(await screen.findByText("logo.svg")).toBeInTheDocument();
    expect(engineMock.compressImageFile).not.toHaveBeenCalled();
    expect(screen.queryByTestId("img-mode-fast")).toBeNull();
    expect(screen.queryByTestId("lossy-confirm-banner")).toBeNull();
    expect(screen.getByTestId("btn-send")).not.toBeDisabled();

    await user.click(screen.getByTestId("btn-send"));
    await waitFor(() => expect(engineMock.preparePayload).toHaveBeenCalledTimes(1));
    const [callInput] = engineMock.preparePayload.mock.calls[0] as [
      { kind: string; name: string; mime: string; data: Uint8Array },
    ];
    expect(callInput.kind).toBe("image");
    expect(callInput.name).toBe("logo.svg");
    expect(callInput.mime).toBe("image/svg+xml");
    expect(Array.from(callInput.data)).toEqual(Array.from(svgBytes));
  });
});
