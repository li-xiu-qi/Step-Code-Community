/**
 * Tool 失败类型化分类测试。
 *
 * 覆盖 classifyToolFailure 的各条分类路径：
 * - errorCode 优先（工具层标记）
 * - Error.code（Node.js 系统错误码）
 * - stderr 文本模式匹配
 * - exit code 映射（bash 约定 126/127）
 * - ENOENT 歧义消解（命令不存在 vs 文件不存在）
 *
 * 以及 buildToolFailurePrompt 的三要素检查（诊断/归因/动作）。
 */
import { describe, expect, it } from 'vitest';
import { classifyToolFailure, buildToolFailurePrompt } from '../../src/agent/toolErrorClassify.js';

describe('classifyToolFailure', () => {
  describe('errorCode 优先', () => {
    it('TOOL_TIMEOUT → timeout', () => {
      const advice = classifyToolFailure('TOOL_TIMEOUT', undefined, 'some error');
      expect(advice.type).toBe('timeout');
      expect(advice.selfHealable).toBe(false);
    });

    it('PERMISSION_DENIED → permission_denied', () => {
      const advice = classifyToolFailure('PERMISSION_DENIED', undefined, 'Access denied');
      expect(advice.type).toBe('permission_denied');
      expect(advice.selfHealable).toBe(false);
    });

    it('COMMAND_NOT_FOUND → command_not_found', () => {
      const advice = classifyToolFailure('COMMAND_NOT_FOUND', undefined, 'not found');
      expect(advice.type).toBe('command_not_found');
      expect(advice.selfHealable).toBe(false);
    });

    it('UNKNOWN_TOOL → command_not_found', () => {
      const advice = classifyToolFailure('UNKNOWN_TOOL', undefined, 'unknown tool');
      expect(advice.type).toBe('command_not_found');
    });
  });

  describe('Error.code（Node.js 系统错误码）', () => {
    it('EACCES → permission_denied', () => {
      const err = Object.assign(new Error('access denied'), { code: 'EACCES' });
      const advice = classifyToolFailure(undefined, err, 'access denied');
      expect(advice.type).toBe('permission_denied');
    });

    it('EPERM → permission_denied', () => {
      const err = Object.assign(new Error('not permitted'), { code: 'EPERM' });
      const advice = classifyToolFailure(undefined, err, 'not permitted');
      expect(advice.type).toBe('permission_denied');
    });

    it('ETIMEDOUT → timeout', () => {
      const err = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      const advice = classifyToolFailure(undefined, err, 'timed out');
      expect(advice.type).toBe('timeout');
    });

    it('ENOENT + "command not found" → command_not_found（歧义消解）', () => {
      const err = Object.assign(new Error('spawn failed'), { code: 'ENOENT' });
      const advice = classifyToolFailure(undefined, err, 'command not found: foo');
      expect(advice.type).toBe('command_not_found');
    });

    it('ENOENT + "No such file" → file_not_found', () => {
      const err = Object.assign(new Error('spawn failed'), { code: 'ENOENT' });
      const advice = classifyToolFailure(undefined, err, 'No such file or directory: /tmp/x');
      expect(advice.type).toBe('file_not_found');
    });
  });

  describe('stderr 文本模式匹配', () => {
    it('"command not found" → command_not_found', () => {
      const advice = classifyToolFailure(undefined, undefined, 'bash: foo: command not found');
      expect(advice.type).toBe('command_not_found');
    });

    it('"is not recognized"（Windows）→ command_not_found', () => {
      const advice = classifyToolFailure(undefined, undefined, "'foo' is not recognized as an internal or external command");
      expect(advice.type).toBe('command_not_found');
    });

    it('"Permission denied" → permission_denied', () => {
      const advice = classifyToolFailure(undefined, undefined, 'bash: /tmp/x: Permission denied');
      expect(advice.type).toBe('permission_denied');
    });

    it('"Access is denied"（Windows）→ permission_denied', () => {
      const advice = classifyToolFailure(undefined, undefined, 'Access is denied.');
      expect(advice.type).toBe('permission_denied');
    });

    it('"SyntaxError" → syntax_error', () => {
      const advice = classifyToolFailure(undefined, undefined, 'SyntaxError: Unexpected token');
      expect(advice.type).toBe('syntax_error');
      expect(advice.selfHealable).toBe(true);
    });

    it('"No such file or directory" → file_not_found', () => {
      const advice = classifyToolFailure(undefined, undefined, 'cat: /tmp/x: No such file or directory');
      expect(advice.type).toBe('file_not_found');
      expect(advice.selfHealable).toBe(true);
    });
  });

  describe('exit code 映射（bash 约定）', () => {
    it('exit 126 → permission_denied', () => {
      const advice = classifyToolFailure(undefined, undefined, 'some output\n\n[退出码：126]');
      expect(advice.type).toBe('permission_denied');
    });

    it('exit 127 → command_not_found', () => {
      const advice = classifyToolFailure(undefined, undefined, 'some output\n\n[退出码：127]');
      expect(advice.type).toBe('command_not_found');
    });
  });

  describe('无法分类', () => {
    it('无 errorCode、无 cause、无匹配模式 → unknown', () => {
      const advice = classifyToolFailure(undefined, undefined, 'something went wrong\n\n[退出码：1]');
      expect(advice.type).toBe('unknown');
      expect(advice.selfHealable).toBe(true);
    });
  });
});

describe('buildToolFailurePrompt', () => {
  it('command_not_found：包含诊断+归因+动作', () => {
    const advice = classifyToolFailure('COMMAND_NOT_FOUND', undefined, 'not found');
    const prompt = buildToolFailurePrompt(advice, 'bash', 'foo: command not found');
    expect(prompt).toContain('命令不存在');
    expect(prompt).toContain('检查命令名是否正确');
    expect(prompt).toContain('确认命令已安装');
    expect(prompt).toContain('原始错误');
  });

  it('permission_denied：包含诊断+归因+动作，且提示不要重试', () => {
    const advice = classifyToolFailure('PERMISSION_DENIED', undefined, 'denied');
    const prompt = buildToolFailurePrompt(advice, 'bash', 'Permission denied');
    expect(prompt).toContain('权限拒绝');
    expect(prompt).toContain('检查文件/目录权限');
    expect(prompt).toContain('不要重复尝试');
  });

  it('syntax_error：可自愈，提示换写法重试', () => {
    const advice = classifyToolFailure(undefined, undefined, 'SyntaxError: bad');
    const prompt = buildToolFailurePrompt(advice, 'bash', 'SyntaxError: bad');
    expect(prompt).toContain('语法或参数错误');
    expect(prompt).toContain('换一种写法重试');
  });

  it('timeout：包含诊断+归因+动作，提示不要原样重试', () => {
    const advice = classifyToolFailure('TOOL_TIMEOUT', undefined, 'timeout');
    const prompt = buildToolFailurePrompt(advice, 'bash', 'Command timed out');
    expect(prompt).toContain('执行超时');
    expect(prompt).toContain('不要原样重试');
  });

  it('file_not_found：可自愈，提示先确认路径', () => {
    const advice = classifyToolFailure(undefined, undefined, 'No such file or directory');
    const prompt = buildToolFailurePrompt(advice, 'read_file', 'No such file: /tmp/x');
    expect(prompt).toContain('目标文件或目录不存在');
    expect(prompt).toContain('list_dir');
  });

  it('长错误信息截断到 500 字符', () => {
    const advice = classifyToolFailure('COMMAND_NOT_FOUND', undefined, 'not found');
    const longError = 'x'.repeat(1000);
    const prompt = buildToolFailurePrompt(advice, 'bash', longError);
    expect(prompt.length).toBeLessThan(1200); // 提示模板 + 500 字符截断 + 省略号
    expect(prompt).toContain('…');
  });
});
