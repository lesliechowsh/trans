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

  it("shows 高清极速 / 原图 toggle for selected images and disables 原图 above 4 MB", async () => {
    const user = userEvent.setup();
    engineMock.compressImageFile.mockResolvedValueOnce({
      data: new Uint8Array(64_000),
      name: "photo.webp",
      mime: "image/webp",
      originalSize: 3_200_000,
      size: 64_000,
      compressed: true,
    });

    const { container } = render(<App />);
    await user.click(screen.getByTestId("tab-send"));

    const imgInput = container.querySelector('input[accept="image/*"]') as HTMLInputElement;
    expect(imgInput).not.toBeNull();

    const smallBytes = new Uint8Array(200_000);
    const smallPhoto = new File([smallBytes], "photo.jpg", { type: "image/jpeg" });
    Object.defineProperty(smallPhoto, "size", { value: 3_200_000 });
    smallPhoto.arrayBuffer = vi.fn(async () => smallBytes.buffer);
    await user.upload(imgInput, smallPhoto);

    expect(await screen.findByTestId("img-mode-fast")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("img-mode-original")).not.toBeDisabled();
    expect(screen.getByText(/→/)).toBeInTheDocument();

    await user.click(screen.getByTestId("img-mode-original"));
    expect(screen.getByTestId("img-mode-original")).toHaveAttribute("aria-checked", "true");

    // Large >4 MB image should keep 高清极速 active and disable 原图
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
    await user.upload(imgInput, largePhoto);

    await waitFor(() => expect(screen.getByTestId("img-mode-original")).toBeDisabled());
    expect(screen.getByTestId("img-mode-fast")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("原图超过 4 MB，已自动使用高清极速")).toBeInTheDocument();
  });
});
