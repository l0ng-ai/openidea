"""Drive `openidea.jvm.redefine` inside a real JDT LS with java-debug.

Usage: python3 -I redefine.py /path/to/jdtls /path/to/com.microsoft.java.debug.plugin-<v>.jar \
       [--bundle /path/to/openidea-jvm-inspect.jar]

The debuggee runs classes javac compiled outside JDT LS's own output, as the IDE's Java build does.
Prints OK/FAIL per check.
"""
import json
import pathlib
import subprocess
import sys
import tempfile
import time

sys.path.append(str(pathlib.Path(__file__).resolve().parent))
sys.dont_write_bytecode = True  # no __pycache__ in the source tree
from jdtls_harness import check, debug_session, finish, kill, report, start_jdtls, stop_jdtls, wait_ready  # noqa: E402

COMMAND = 'openidea.jvm.redefine'
PROGRAM = '''import java.util.List;
public class Swap {
    static int size() {
        int n = List.of(1, 2, 3).stream().filter(x -> x > 0).map(x -> x + 1).toList().size();
        return n; // @size
    }
    public static void main(String[] a) throws Exception {
        while (true) {
            System.out.println("size=" + size());
            Thread.sleep(200);
        }
    }
}
class Unused { static int one() { return 1; } }
'''

args = sys.argv[1:]
bundle = pathlib.Path(__file__).resolve().parents[1] / 'openidea-jvm-inspect.jar'
if '--bundle' in args:
    i = args.index('--bundle')
    bundle = pathlib.Path(args[i + 1]).resolve()
    del args[i:i + 2]
home, java_debug = (pathlib.Path(a).resolve() for a in args[:2])
# resolved: on macOS the temp dir is under the /var symlink, and JDT LS matches canonical URIs
work = pathlib.Path(tempfile.mkdtemp(prefix='openidea-jvm-redefine-')).resolve()
project = work / 'project'
(project / 'src').mkdir(parents=True)
source = project / 'src' / 'Swap.java'
source.write_text(PROGRAM)
classes = work / 'classes'
jdtls = lsp = None
launched = []


def compile(text):
    source.write_text(text)
    subprocess.run(['javac', '-g', '-d', str(classes), str(source)], check=True)
    return [str(classes / 'Swap.class'), str(classes / 'Unused.class')]


def line(text):
    return next(i for i, t in enumerate(text.splitlines(), 1) if t.endswith('// @size'))


def stopped(d, what):
    e = d.wait_event(lambda e: e['event'] == 'stopped', 30, what)
    thread = e['body']['threadId']
    top = d.request('stackTrace', {'threadId': thread})['body']['stackFrames'][0]
    return thread, e['body']['reason'], top


def printed(d, text, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        if text in ''.join(d.output):
            return True
        time.sleep(0.1)
    return False


def run(project_name):
    compile(PROGRAM)
    d = debug_session(lsp, 'openidea-jvm-redefine')
    d.start('launch', {'mainClass': 'Swap', 'projectName': project_name, 'modulePaths': [], 'classPaths': [str(classes)],
                       'cwd': str(project), 'console': 'internalConsole', 'shortenCommandLine': 'none'})
    pid = d.wait_event(lambda e: e['event'] == 'processid', 60, 'processid')['body']['processId']
    launched.append(pid)
    target = {'pid': pid, 'host': None, 'port': None, 'generation': 0}
    d.wait_event(lambda e: e['event'] == 'initialized', 60, 'initialized')
    d.request('configurationDone')
    check('the program runs', printed(d, 'size=3'), d.output[-3:])

    files = compile(PROGRAM.replace('return n;', 'return n + 40;'))
    reply = lsp.command(COMMAND, target, {'files': files})
    check('running: only the loaded class is reloaded', reply == {'ok': {'classes': ['Swap']}}, reply)
    check('running: new calls use the new body', printed(d, 'size=43'), d.output[-3:])

    text = PROGRAM.replace('return n;', 'return n + 40;')
    bp = {'source': {'path': str(source)}, 'breakpoints': [{'line': line(text)}]}
    d.request('setBreakpoints', bp)
    thread, reason, top = stopped(d, 'breakpoint')
    check('stops in the reloaded method', reason == 'breakpoint' and top['line'] == line(text), (reason, top))
    files = compile(PROGRAM.replace('return n;', 'return n + 70;'))
    reply = lsp.command(COMMAND, target, {'files': files})
    check('suspended: reloads', reply.get('ok', {}).get('classes') == ['Swap'], reply)
    # java-debug drops the frame of the old code and steps into the method again.
    thread, reason, top = stopped(d, 're-entered')
    check('the old frame is dropped', reason == 'step', (reason, top))
    hits = []
    for _ in range(2):
        d.request('continue', {'threadId': thread})
        thread, reason, top = stopped(d, 'after the reload')
        hits.append((reason, top['name'], top['line']))
    check('the breakpoint is set again in the new class',
          all(r == 'breakpoint' and n.startswith('Swap.size') and at == line(text) for r, n, at in hits), hits)
    d.request('setBreakpoints', dict(bp, breakpoints=[]))
    d.request('continue', {'threadId': thread})
    check('suspended: new calls use the new body', printed(d, 'size=73'), d.output[-3:])

    files = compile(PROGRAM.replace('class Unused', 'class Extra {}\nclass Unused').replace(
        '    public static void main', '    static void added() {}\n    public static void main'))
    reply = lsp.command(COMMAND, target, {'files': files})
    check('an added method is refused', 'not implemented' in reply.get('ok', {}).get('error', ''), reply)
    d.request('disconnect', {'terminateDebuggee': True}, 20)


try:
    wanted = [COMMAND, 'vscode.java.startDebugSession']
    jdtls, lsp, registered = start_jdtls(home, work, project, [java_debug, bundle], wanted)
    if check('JDT LS registers the command and java-debug', all(c in registered for c in wanted), registered):
        wait_ready(lsp)
        lsp.notify('textDocument/didOpen', {'textDocument': {'uri': source.as_uri(), 'languageId': 'java', 'version': 1,
                                                             'text': PROGRAM}})
        lsp.command('vscode.java.updateDebugSettings', json.dumps({'hotCodeReplace': 'auto', 'logLevel': 'WARNING'}))
        for _ in range(20):
            main = lsp.command('vscode.java.resolveMainClass', project.as_uri())
            if main:
                break
            time.sleep(1)
        run(main[0].get('projectName'))
except Exception as e:
    report('FAIL', 'harness', repr(e))
finally:
    kill([], launched)
    if lsp:
        stop_jdtls(jdtls, lsp)
sys.exit(finish(work))
