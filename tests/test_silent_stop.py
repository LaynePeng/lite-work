# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 lite-work contributors

"""静默停下防护测试。

约束：Agent 停下来时必须带话——进度 / 结论 / 问题，三者之一。
空正文收尾（用户侧的「转完圈什么都没说」）在任何路径下都不允许出现。

覆盖：
1. `_finish` 兜底：所有收尾路径（成功 / 停止 / 步数上限 / LLM 报错）都补正文；
2. 空响应不算合法收尾：空白字符也算空，注入提醒再给一轮；
3. 兜底文案带上本轮真实工作量，不是一句无信息量的「已完成」。
"""
from __future__ import annotations

import os

from litework.core.agent_loop import SILENT_STOP_REMINDER, blank_reply_fallback
from litework.core.agent_loop import AgentLoop
from litework.core.kernel import Kernel
from litework.core.session_store import SessionStore
from litework.core.types import Message
from litework.tools.registry import ToolRegistry
from tests.conftest import MockLLMAdapter, tool_call

SYSTEM_PROMPT = "你是测试 Agent。"


def _make_loop(tmp_path, adapter, registry=None, **kwargs):
    kernel = Kernel("silent-session")
    store = SessionStore(str(tmp_path / "sessions"))
    registry = registry or ToolRegistry()
    loop = AgentLoop(kernel=kernel, adapter=adapter, registry=registry,
                     session_store=store, max_steps=10, **kwargs)
    loop.workspace = str(tmp_path)
    return loop, kernel, store


def _write_registry(tmp_path):
    registry = ToolRegistry()

    async def write_file(args):
        p = os.path.join(str(tmp_path), args["filePath"])
        os.makedirs(os.path.dirname(p) or str(tmp_path), exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            f.write(args.get("content", ""))
        return "[Success] 已写入"

    registry.register("write_file", "写文件", {"type": "object"}, write_file)
    return registry


# ---------------------------------------------------------------- 兜底文案

def test_fallback_includes_workload():
    """兜底文案要说明本轮真实做了什么，而不是一句「已完成」。"""
    text = blank_reply_fallback({"tool_calls": 7, "turns": 4}, last_tool="write_file")
    assert "7 次工具调用" in text and "4 轮推理" in text
    assert "write_file" in text
    assert "继续" in text           # 给出可执行的下一步


def test_fallback_without_tools_or_last_tool():
    text = blank_reply_fallback({"tool_calls": 0, "turns": 2})
    assert "2 轮" in text
    assert "最后一次操作" not in text


def test_fallback_handles_missing_stats():
    """stats 缺字段也不能抛错（收尾路径上抛错会盖掉真实结果）。"""
    assert blank_reply_fallback({})
    assert blank_reply_fallback({"tool_calls": None, "turns": None})


def test_silent_stop_reminder_demands_one_of_three():
    """提醒文本必须给出三条合法出路，否则模型不知道怎么做。"""
    for kw in ("继续调用工具", "最终结论", "提出具体问题"):
        assert kw in SILENT_STOP_REMINDER


# ---------------------------------------------------------------- 路径覆盖

async def test_success_finish_keeps_original_text(tmp_path):
    """正常收尾：原正文不被兜底覆盖。"""
    adapter = MockLLMAdapter([("这是正常结论。", [])])
    loop, _, store = _make_loop(tmp_path, adapter)

    result, _ = await loop.run_task("随便问问", system_prompt=SYSTEM_PROMPT)

    assert result == "这是正常结论。"
    snap = store.load("silent-session")
    assistant = [m for m in snap.messages if m.role == "assistant"]
    assert assistant and assistant[-1].content == "这是正常结论。"
    assert not any("本次未产生文字结论" in (m.content or "") for m in snap.messages)


async def test_blank_content_is_not_a_silent_stop(tmp_path):
    """模型只吐空白字符 → 不算合法收尾，先注入提醒；最终仍必须有正文。"""
    adapter = MockLLMAdapter([
        ("   \n  ", []),        # 空白，应被判为静默停下 → 注入提醒
        ("补上的结论。", []),
    ])
    loop, _, store = _make_loop(tmp_path, adapter)

    result, _ = await loop.run_task("做点事", system_prompt=SYSTEM_PROMPT)

    assert result == "补上的结论。"
    assert len(adapter.calls) == 2
    joined = "\n".join((m.content or "") for m in store.load("silent-session").messages)
    assert "没有任何输出就停下了" in joined


async def test_repeated_blank_responses_end_with_text(tmp_path):
    """连续空响应被判失败时，返回内容同样不能是空的。"""
    adapter = MockLLMAdapter([("", []), ("", []), ("", []), ("", [])])
    loop, _, store = _make_loop(tmp_path, adapter)

    result, stats = await loop.run_task("做点事", system_prompt=SYSTEM_PROMPT)

    assert result.strip()                      # 有正文
    assert "空响应" in result
    assert stats["status"] == "FAILED_MAX_TURNS"
    assistant = [m for m in store.load("silent-session").messages if m.role == "assistant"]
    assert assistant and (assistant[-1].content or "").strip()


async def test_max_steps_exit_has_content(tmp_path):
    """达到步数上限退出时，正文不能为空（原实现有兜底文案，这里锁住不回归）。"""
    adapter = MockLLMAdapter([
        ("", [tool_call("write_file", '{"filePath":"a.txt","content":"x"}')]),
    ] * 10)
    loop, _, _ = _make_loop(tmp_path, adapter, _write_registry(tmp_path))

    result, stats = await loop.run_task("改点东西", system_prompt=SYSTEM_PROMPT)

    assert result.strip()
    assert stats["status"] == "FAILED_MAX_TURNS"


async def test_finish_fills_blank_content_and_persists(tmp_path):
    """直接调 _finish 传空内容：必须补正文，并落进消息链（重开历史仍可见）。"""
    adapter = MockLLMAdapter([])
    loop, kernel, store = _make_loop(tmp_path, adapter)
    loop.state.status = loop.state.status
    messages = kernel.ctx.messages

    content, _ = await loop._finish("", messages, {"tool_calls": 3, "turns": 2}, True)

    assert content.strip()
    assert "3 次工具调用" in content
    assistant = [m for m in store.load("silent-session").messages if m.role == "assistant"]
    assert assistant and assistant[-1].content == content


async def test_finish_emits_message_added_for_fallback(tmp_path):
    """兜底正文要发 message:added，否则前端流式轮次结束后拼不出这条消息。"""
    adapter = MockLLMAdapter([])
    loop, kernel, _ = _make_loop(tmp_path, adapter)
    added = []
    kernel.events.on("message:added", lambda d: added.append(d["message"]))

    content, _ = await loop._finish("", kernel.ctx.messages, {}, False)

    assert any(m["role"] == "assistant" and m["content"] == content for m in added)


async def test_finish_does_not_duplicate_non_blank_content(tmp_path):
    """真实收尾路径下不重复插消息（避免每次结束都多一条 assistant 气泡）。

    正常完成时 assistant 正文已由主循环入链，_finish 只做收尾；
    这里预置一条同样的消息模拟该状态，断言不会再来一条。
    """
    adapter = MockLLMAdapter([])
    loop, kernel, _ = _make_loop(tmp_path, adapter)
    kernel.ctx.messages.append(Message(role="assistant", content="已有结论。"))
    added = []
    kernel.events.on("message:added", lambda d: added.append(d["message"]))

    await loop._finish("已有结论。", kernel.ctx.messages, {}, False)

    assert added == []
    assert len([m for m in kernel.ctx.messages if m.role == "assistant"]) == 1


async def test_stopped_finish_has_content(tmp_path):
    """用户停止路径同样带正文（[Stopped] 文案非空）。"""
    adapter = MockLLMAdapter([("", [tool_call("write_file", '{"filePath":"a.txt","content":"x"}')]),
                              ("继续", [])])
    loop, _, _ = _make_loop(tmp_path, adapter, _write_registry(tmp_path))
    loop._check_abort = lambda: True  # 一进循环就认为被停止

    result, stats = await loop.run_task("改点东西", system_prompt=SYSTEM_PROMPT)

    assert "Stopped" in result
    assert stats["status"] == "STOPPED"
