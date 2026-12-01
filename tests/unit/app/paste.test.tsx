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
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("unified send & paste flow", () => {
  it("fills textarea from clipboard paste button and detects URL subkind", async () => {
    const user = userEvent.setup();
    const clipboard = installClipboardMock({
      readText: vi.fn().mockResolvedValue("https://sonicdrop.dev/hello"),
    });
    render(<App />);

    await user.click(screen.getByTestId("tab-send"));
    await user.click(await screen.findByTestId("btn-paste-clipboard"));

    await waitFor(() =>
      expect(screen.getByTestId("send-textarea")).toHaveValue("https://sonicdrop.dev/hello"),
    );
    expect(clipboard.readText).toHaveBeenCalledTimes(1);
    expect(screen.getByText("链接")).toBeInTheDocument();
  });

  it("prepares and starts silent sound transmission for short text", async () => {
    const user = userEvent.setup();
    installClipboardMock();
    render(<App />);

    await user.click(screen.getByTestId("tab-send"));
    await user.type(await screen.findByTestId("send-textarea"), "hello sonicdrop");
    await user.click(screen.getByTestId("btn-send"));

    await waitFor(() => expect(engineMock.preparePayload).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(engineMock.startAcousticSend).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("btn-stop")).toBeInTheDocument();
    expect(screen.getByTestId("send-progress")).toBeInTheDocument();

    await user.click(screen.getByTestId("btn-stop"));
    await waitFor(() => expect(screen.queryByTestId("btn-stop")).not.toBeInTheDocument());
  });

  it("shows QR canvas only after clicking send in optical channel", async () => {
    const user = userEvent.setup();
    installClipboardMock();
    render(<App />);

    await user.click(screen.getByTestId("tab-send"));
    await user.click(screen.getByTestId("channel-optical"));
    expect(screen.queryByTestId("qr-canvas")).toBeNull();

    await user.type(await screen.findByTestId("send-textarea"), "optical test payload");
    await user.click(screen.getByTestId("btn-send"));

    await waitFor(() => expect(engineMock.startOpticalSend).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("qr-canvas")).toBeInTheDocument();
    expect(await screen.findByTestId("btn-stop")).toBeInTheDocument();
  });
});
