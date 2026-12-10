# Durable Eats DeepSeek experiment

原始提交 b68bdc5cf4baf864f73e3f183ef9263704280d8f。此分支只改 Concierge 模型工厂、依赖、用量采集及实验脚本。业务源码、Agent 提示词及 A2UI/Renderer 路径沿用固定提交。旧 Temporal 模型键保留用于登记和回放。真正发给供应商的模型是 deepseek-flash，显式关闭 thinking，出错时返回失败状态。

## 已验证结果

原生确定性离线流程回归通过，Go BFF 编译通过。三个本地测试验证显式离线入口、缺凭据拒绝、公开接口形式的正常工具往返，以及发送一次请求后返回脱敏 HTTP 401。测试使用回环 HTTP 固件。真实模型启动被本机环境变量缺失拦截，供应商请求和费用为零。

G0 原生分组此前有九次连续交互，实测购物车跨 Agent 延续和高额订单先审批再启动。空购物车默认下单和阶段栏错误分别来自原生工作流和 React 展示逻辑。G1 对真实模型自生 A2UI、协同生成及 Q1–Q20 无运行证据，目前无法比较。

## 本地复现

在 backend 下运行 go test -mod=readonly -count=1 -v ./pkg/concierge。真实文本冒烟测试需要显式设置 DURABLE_DEEPSEEK_LIVE_TEST=1 和 OFFLINE_MODE=false，令运行它的进程继承本机配置的 DEEPSEEK_API_KEY。不要把凭据作为命令行参数。

从仓库根目录运行以下独立实验脚本。DURABLE_PREVIOUS_RUN 指向既有离线实验环境目录，DURABLE_EVIDENCE_DIR 指向一个单独的新采集目录。DURABLE_PLAYWRIGHT 指向本机 Playwright 模块；复用本机 Edge。启动前确保 5173、7233、8000 和 9001–9004 可用。

~~~powershell
& research/durable-eats-deepseek/runtime.ps1 Build
& research/durable-eats-deepseek/runtime.ps1 Start
try {
    node research/durable-eats-deepseek/capture-concierge.cjs
} finally {
    & research/durable-eats-deepseek/runtime.ps1 Stop
}
~~~

浏览器脚本只进入 Durable Eats，并在预期的 $115.00 购物车未显示时停止确认。用原生界面、只读 Temporal 历史和浏览器 SSE 记录核对实际工具与界面。启动器只让 BFF 子进程取得模型凭据，监听绑定限于回环地址。
