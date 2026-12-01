import { defineServerPlugin } from "@expect2/hq2-plugin/server";

export default defineServerPlugin((ctx) => {
  async function notify(title: string, body: string): Promise<void> {
    if (process.platform === "darwin") {
      const script = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`;
      await ctx.exec("osascript", ["-e", script]);
    } else if (process.platform === "linux") {
      await ctx.exec("notify-send", [title, body]);
    }
  }

  ctx.onSessionEvent(async (event) => {
    if (event.type !== "session.updated") return;
    const { session } = event;
    if (session.status === "waiting_for_input") {
      await notify(
        `hq2 · ${session.title || session.name} waiting for input`,
        session.statusDetail ?? "Waiting for your response",
      );
    } else if (session.status === "crashed") {
      await notify(
        `hq2 · ${session.title || session.name} crashed`,
        session.statusDetail ?? "Crash-loop circuit breaker tripped",
      );
    }
  });

  ctx.handleCli("notify", async (args) => {
    const message = args.join(" ").trim() || "Attention requested from hq2";
    await notify("hq2", message);
    return `Sent notification: ${message}`;
  });
});
