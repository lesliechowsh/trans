// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../../src/app/engine", async () => (await import("./engine-mock")).engineMock);

import App from "../../../src/app/App";
import { useAppStore } from "../../../src/app/store";
import {
  captureOpticalReceiveHandlers,
  engineMock,
  installClipboardMock,
  preparedPayload,
  resetEngineMock,
} from "./engine-mock";

beforeEach(() => {
  resetEngineMock();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("optical receive flow", () => {
  it("surfaces verified text and copies only on explicit user click by default", async () => {
    const user = userEvent.setup();
    const clip = installClipboardMock({ writeText: vi.fn().mockResolvedValue(undefined) });
    const captured = captureOpticalReceiveHandlers(engineMock);

    render(<App />);
    await user.click(await screen.findByTestId("btn-light-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      captured.handlers!.onEnvelope?.(new Uint8Array([0x53, 0x44, 0x33, 0x01]), 7);
    });

    const card = await screen.findByTestId("incoming-message");
    await waitFor(() => expect(card).toHaveTextContent("你好光传"));
    expect(card).toHaveTextContent("已收到");
    expect(card).toHaveTextContent("已完整校验");
    expect(card).toHaveTextContent("请确认来自你自己的设备后再打开或复制");

    expect(clip.writeText).not.toHaveBeenCalled();
    await user.click(within(card).getByRole("button", { name: "复制" }));
    await waitFor(() => expect(clip.writeText).toHaveBeenCalledWith("你好光传"));
  });

  it("auto-copies text only when user explicitly opts in", async () => {
    const user = userEvent.setup();
    const clip = installClipboardMock({ writeText: vi.fn().mockResolvedValue(undefined) });
    const captured = captureOpticalReceiveHandlers(engineMock);

    render(<App />);
    await user.click(await screen.findByTestId("btn-light-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      useAppStore.getState().updateSetting("autoCopy", true);
    });
    act(() => {
      captured.handlers!.onEnvelope?.(new Uint8Array([0x53, 0x44, 0x33, 0x01]), 8);
    });

    await waitFor(() => expect(clip.writeText).toHaveBeenCalledWith("你好光传"));
  });

  it("handles encrypted envelopes with inline password unlock and wrong-password error", async () => {
    const user = userEvent.setup();
    installClipboardMock();
    const captured = captureOpticalReceiveHandlers(engineMock);

    engineMock.inspectIncomingEnvelope.mockReturnValue({
      metadata: { ...preparedPayload.metadata, encrypted: true, name: "secret.txt" },
      needsPassphrase: true,
      sha256: preparedPayload.sha256,
    });
    engineMock.unpackIncomingEnvelope
      .mockResolvedValueOnce({
        ok: false,
        wrongPassphrase: true,
        message: "密码不正确，请重新输入。",
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          metadata: { ...preparedPayload.metadata, encrypted: true, name: "secret.txt" },
          data: new TextEncoder().encode("top-secret-42"),
          text: "top-secret-42",
          sha256: preparedPayload.sha256,
        },
        subkind: "text",
      });

    render(<App />);
    await user.click(await screen.findByTestId("btn-light-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      captured.handlers!.onEnvelope?.(new Uint8Array([0x53, 0x44, 0x33, 0x01, 0x02]), 9);
    });

    const input = await screen.findByTestId("unlock-passphrase-input");
    await user.type(input, "wrong");
    await user.click(screen.getByTestId("btn-unlock-item"));
    expect(await screen.findByTestId("unlock-error")).toHaveTextContent("密码不正确");

    await user.clear(input);
    await user.type(input, "correct-pass");
    await user.click(screen.getByTestId("btn-unlock-item"));
    await waitFor(() =>
      expect(screen.getByTestId("incoming-message")).toHaveTextContent("top-secret-42"),
    );
  });

  it("stops optical scanning with btn-light-stop", async () => {
    const user = userEvent.setup();
    const captured = captureOpticalReceiveHandlers(engineMock);
    render(<App />);

    await user.click(await screen.findByTestId("btn-light-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    await user.click(await screen.findByTestId("btn-light-stop"));
    await waitFor(() => expect(screen.getByTestId("btn-light-listen")).toBeInTheDocument());
  });
});
