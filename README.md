# 教学工具路演证据流核验台

教研活动的主持、演示人员和独立观察席使用离线工作台复核演示片段。所有示例均为合成活动。工作台保存能追及原始字节的内部档案，另提供公开片段清单。

## 协议

输入为 UTF-8，以 LF 或 CRLF 分行，空行完结一条记录。每条包含唯一 event 和 id，id 标识会话，多个 data 行拼成一个 JSON 对象。冒号起始行是注释。坏记录恢复到下一个空行；若一条补答辩记录未以空行收尾，读到下一段的 event 行时即按“缺少空行结尾”报案，并从该事件行起继续读取正在播放的节目。原件位置用半开字节区间，支持任意读块大小。

来源清单 sources 含唯一 id 与本地相对 path。活动目录有 show、rooms 和 seats，席位含 id、room、role。主持席 moderator 开闭和登记答辩，演示席 operator 登记操作与片段，观察席 observer 独立出具核查。

- 公共事件属性为 sequence、minute、received 和 seat。open 含 team、room。step 含 tool、result（done 或 error）、note。answer 含 topic、text。clip 含 clip、半开范围 start 和 end、access（public 或 internal）。close 的 outcome 为 complete 或 abandoned。可选 round 标明轮次（缺省为 1）；同一会话在首轮闭幕后可带第二轮 sequence 重开，各轮序列与闭幕互不覆盖。
- 独立观察文件的 checks 包含 id、session、clip、seat、seen、观察范围和 verdict（confirmed 或 obscured）；可选 round 指明所核对的轮次（缺省为 1）。有效观察覆盖整个片段。会话需要有效闭幕与成功操作，观察证据有冲突时暂停放行；每轮按其自身闭幕判断，首轮闭幕在第二轮之后仍可查。
- 发布接收文件格式为 show-receipts/1，含 show、签发摘要 report、distributor 和 copies。每项有 session、clip、begin、end、received、disposition（ready 或 declined），可选 round 指明交付的是哪一轮的片段（缺省为 1）。签发之前的来单与未批准的片段单独登记。

## 使用

使用 Node.js 22 和锁定依赖构建。npm run desk -- --help 可查看入口。preview、issue 按收件截止时间计算结论。verify 用原始输入复算。evidence 面向工作人员复核原字节，public 只列出准许发布的片段。changes 比较两个期次。reconcile 和 verify-reconciliation 对签发范围及实际交付接收记录进行复核。corrections 与 verify-corrections 处理两轮更正（见下）。

npm test 执行全部测试。npm run acceptance 验收早晚两期、逐字节解析、独立观察、原件核对和历史档复算。

## 排映、现场回单和异常处理

schedule 读取 show-programme/1 计划。该计划指定 show、report、edition、slots 和 requests。场次包含 id、room、begin、end、capacity。申请包含 id、session、clip、audience、priority、submitted 和依先后排列的 preference 场次编号；可选 round 指明所申请的轮次（缺省为 1），批准只在该轮有效。已批准片段按优先级及收件时点安排，按实用时长和场地冲突检查。一段片只能在一期计划中安排一次。verify-schedule 可复算已签发的安排，compare-schedules 帮助查变动。

venue 对照已签发安排核对 show-venue/1 格式的真实放映复核。填写 programme 摘要、show、具备房间资格的 seats 和 observations。观察行记载 id、seat、request、room、from、to、recorded、audience 和 result。结果为 played、interrupted 或 cancelled。有争议的记录与未经授权的来源分别显示。verify-venue 用原始材料复核已经签发的核对单。

triage 汇总已签发的异常。followup 对比不同期次。audit-intake 复查某个来件原始半开字节区间里与异常相交的确切记录，可能损坏的原文以 Base64 回传。recover 可对原始问题提供另行签认的补证、豁免和重新打开。show-repairs/1 修复日志需绑定原报告摘要和实际问题内容，记录 desks 和 tickets。问题不因其他报告中存在相似条目而被关闭。

## 两轮更正

corrections 读取两期已签发档和 show-corrections/1 更正计划，按两轮各自的截止时间给出编辑视图。计划含 show、rounds（两期，各带 id、report 和 cutoff）、consents（id、round、kind、expires、可选 withdrawn）、withdrawals（id、round、session、clip、recorded、explanation）和 corrections（id、round、target、session、question、evidence、received、requires）。

- evidence 为 { session, round, sequence }，必须落在更正自己那一轮；requires 列出的同意书也必须属于同一轮。target 指向被更正的期次，不能是更晚的一期。
- 更正状态为 applied、pending 或 rejected，并给出原因（not_received、evidence_missing、before_evidence、consent_withdrawn、consent_expired、wrong_round_evidence、future_round_target、scope_from_other_round 等）。只有 applied 的更正替换已确认回答；pending 和 rejected 一律保留原回答。
- answers 展示每题 confirmed（该轮闭幕时的回答）和 effective（生效回答），以及 applied、pending、rejected 列表。
- rounds 给出每轮的主持结论（各会话 outcome 与 closure 事件）和 segments；每段带 observations、观察条件与发布条件（public、internal、withheld、withdrawn）。一轮内撤回的片段只在那一轮失效，另一轮的同名片段与既有的签发档不受影响。
- 同意书在截止时间后有 expired；在复核时点前被撤回为 withdrawn；撤回记录的时点以复核截止为准，不改写已签发档。

issue-corrections 落盘（write-once），verify-corrections 用两期签发档与计划原样复算。另外，verify 只按签发档记录的来源批次复算，因此同一 manifest 后来加入的第二批原料不会妨碍旧档的复核；缺少或改动了旧档批次内的来源仍会报错。
