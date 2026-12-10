# Durable Eats DeepSeek experiment

原始提交 b68bdc5cf4baf864f73e3f183ef9263704280d8f。此分支只改 Concierge 模型工厂、依赖、用量采集及实验脚本。业务源码、Agent 提示词及 A2UI/Renderer 路径沿用固定提交。旧 Temporal 模型键保留用于登记和回放。真正发给供应商的模型是 deepseek-flash，显式关闭 thinking，出错时返回失败状态。

## 已验证结果

原生离线回归、接口测试和 Go BFF 编译全部通过。续跑在解决内部模型登记键覆盖后完成真实 DeepSeek 会话，同一会话通过原生界面执行 9 次后续操作，记录 26 次成功模型活动。正式运行结果见[脱敏实验报告](report.md)。

两组均观察到正确的审批与订单执行，也复核出聊天履约状态提前和审批后系统指令被标成用户消息。真实模型生成了已呈现的对话文字，组件与动作沿用原生模板。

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
