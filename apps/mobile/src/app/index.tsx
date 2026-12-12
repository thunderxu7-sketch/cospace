import { Redirect } from "expo-router";
import { View } from "react-native";
import { Button, layout, ScreenState } from "@/components/ui";
import { useSession } from "@/core/session";

export default function EntryScreen() {
  const { account, phase, notice, retryStorage } = useSession();
  if (phase === "restoring" || phase === "clearing") {
    return (
      <View style={[layout.screen, layout.centered]}>
        <ScreenState
          title={
            phase === "clearing" ? "正在清除此手机的连接…" : "正在恢复工作区…"
          }
          loading
        />
      </View>
    );
  }
  if (phase === "locked" || phase === "unreadable") {
    return (
      <View testID="session-locked" style={[layout.screen, layout.centered]}>
        <ScreenState
          icon="lock"
          title={
            phase === "locked" ? "断开未完成，工作区已锁定" : "暂时无法恢复连接"
          }
          message={notice}
          action={
            <Button
              testID="retry-session-storage"
              label={phase === "locked" ? "重试清除" : "重试恢复"}
              onPress={() => void retryStorage()}
            />
          }
        />
      </View>
    );
  }
  if (!account) return <Redirect href="/connect" />;
  if (account.pendingReview) {
    return (
      <Redirect
        href={{
          pathname: "/review/[id]",
          params: { id: account.pendingReview.id },
        }}
      />
    );
  }
  return <Redirect href="/(workspace)/inbox" />;
}
