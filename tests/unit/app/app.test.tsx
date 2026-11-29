// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../../src/app/engine", async () => (await import("./engine-mock")).engineMock);

import App from "../../../src/app/App";
import { useAppStore } from "../../../src/app/store";
import { engineMock, installClipboardMock, resetEngineMock } from "./engine-mock";

beforeEach(() => {
  resetEngineMock();
  installClipboardMock();
  useAppStore.setState(useAppStore.getInitialState(), true);
  // These cases exercise playback, not the audible-output gate.
  useAppStore.setState({ audibleCheck: { status: "passed", tone: "completed", reason: null } });
});

describe("app shell", () => {
  it("renders the title and switches between send, receive and light modes", async () => {
    const user = userEvent.setup();
    render(<App />);

    expect(screen.getByTestId("app-title")).toHaveTextContent("声传");
    // The app opens on the always-on inbox.
    expect(await screen.findByTestId("btn-listen")).toBeInTheDocument();
    expect(screen.getByTestId("receive-progress")).toBeInTheDocument();
    expect(screen.getByTestId("install-banner")).toBeInTheDocument();

    await user.click(screen.getByTestId("mode-send"));
    expect(await screen.findByTestId("send-textarea")).toBeInTheDocument();
    expect(screen.getByTestId("btn-send-text")).toBeInTheDocument();

    await user.click(screen.getByTestId("mode-receive"));
    expect(await screen.findByTestId("btn-listen")).toBeInTheDocument();
    expect(screen.getByTestId("receive-progress")).toBeInTheDocument();

    await user.click(screen.getByTestId("mode-light"));
    expect(await screen.findByTestId("qr-canvas")).toBeInTheDocument();
    expect(screen.getByTestId("light-fps")).toBeInTheDocument();
    expect(screen.getByTestId("light-send")).toHaveAttribute("aria-selected", "true");

    await user.click(screen.getByTestId("light-receive"));
    expect(await screen.findByTestId("camera-video")).toBeInTheDocument();
    expect(screen.getByTestId("light-last-scan")).toHaveTextContent("尚未扫描");
    expect(screen.getByTestId("light-progress")).toBeInTheDocument();

    await user.click(screen.getByTestId("mode-send"));
    expect(await screen.findByTestId("send-textarea")).toBeInTheDocument();
  });

  it("shows the empty history state in receive mode", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("mode-receive"));

    const history = screen.getByTestId("history-list");
    expect(history).toHaveTextContent("暂无传输记录");
    expect(history).toHaveTextContent("最多 50 条 / 20 MB");
  });

  it("restarts a stopped sound send from the pending card", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("mode-send"));
    await user.type(await screen.findByTestId("send-textarea"), "restart me");
    await user.click(screen.getByTestId("btn-send-text"));
    await waitFor(() => expect(engineMock.startSoundSend).toHaveBeenCalledTimes(1));

    const stop = await screen.findByTestId("btn-stop");
    await waitFor(() => expect(stop).not.toBeDisabled());
    await user.click(stop);

    const restart = await screen.findByTestId("btn-restart");
    await user.click(restart);
    await waitFor(() => expect(engineMock.startSoundSend).toHaveBeenCalledTimes(2));
  });

  it("renders and switches modes without console errors", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();

    render(<App />);
    await user.click(screen.getByTestId("mode-receive"));
    await user.click(screen.getByTestId("mode-light"));
    await user.click(screen.getByTestId("light-receive"));
    await user.click(screen.getByTestId("light-send"));
    await user.click(screen.getByTestId("mode-send"));

    await waitFor(() => expect(useAppStore.getState().mode).toBe("send"));
    expect(engineMock.renderQrPlaceholder).toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
