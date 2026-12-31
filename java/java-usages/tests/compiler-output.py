"""JDT compiles Maven modules outside target/classes. Java 25 on PATH: compiler-output.py /path/to/jdtls."""
import os
from pathlib import Path
import shutil
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'jvm-inspect/tests'))
from jdtls_harness import launch_jdtls, stop_jdtls

home = Path(sys.argv[1]).resolve()
bundle = Path(__file__).resolve().parents[1] / 'openidea-java-usages.jar'
settings = {'java': {'import': {'gradle': {'enabled': False}}}}


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def create(project):
    head = '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>'
    write(project / 'pom.xml', f'''{head}<groupId>example</groupId><artifactId>root</artifactId><version>1</version>
<packaging>pom</packaging><modules><module>core</module><module>app</module></modules>
<properties><maven.compiler.release>21</maven.compiler.release></properties></project>''')
    parent = '<parent><groupId>example</groupId><artifactId>root</artifactId><version>1</version></parent>'
    write(project / 'core/pom.xml', f'{head}{parent}<artifactId>core</artifactId></project>')
    write(project / 'app/pom.xml', f'''{head}{parent}<artifactId>app</artifactId><dependencies><dependency>
<groupId>example</groupId><artifactId>core</artifactId><version>1</version></dependency></dependencies></project>''')
    write(project / 'core/src/main/java/core/Core.java', 'package core; public class Core { gen.Gen gen; }')
    write(project / 'core/src/main/resources/core.properties', 'a=1')
    write(project / 'core/target/generated-sources/protobuf/java/gen/Gen.java', 'package gen; public class Gen {}')
    write(project / 'app/src/main/java/app/App.java', 'package app; public class App { core.Core core; }')
    write(project / 'core/target/classes/core/Core.class', 'compiled by Maven')


def session(work, bundles, check):
    project = work / 'project'
    shutil.rmtree(work / 'config', ignore_errors=True)
    process, lsp = launch_jdtls(home, work)
    try:
        uri = project.as_uri()
        response = lsp.request('initialize', {
            'processId': os.getpid(), 'rootUri': uri, 'capabilities': {},
            'workspaceFolders': [{'name': project.name, 'uri': uri}],
            'initializationOptions': {'settings': settings, 'bundles': bundles}})
        assert 'result' in response, response
        lsp.notify('initialized', {})
        lsp.wait_event(lambda event: event.get('method') == 'language/status' and
                       event['params'].get('type') == 'ServiceReady', 120, 'Maven import')
        if bundles:
            generated = project / 'core/target/generated-sources/protobuf/java'
            lsp.command('openidea.java.generatedSources', {'path': str(generated), 'test': False})
        check(project, lsp)
    finally:
        stop_jdtls(process, lsp)


def build(lsp):
    result = lsp.request('java/buildWorkspace', True)
    assert result.get('result') == 1, result


def compiled(work, module, name):
    return (work / 'data/.openidea-classes' / module / 'target/classes' / f'{name}.class').is_file()


def redirected(work):
    def check(project, lsp):
        maven = project / 'core/target/classes'
        write(maven / 'core/Core.class', 'compiled by Maven')
        build(lsp)
        pom = project / 'core/pom.xml'
        for phase in ('import', 'POM change'):
            if phase == 'POM change':
                pom.write_text(pom.read_text().replace('</project>', '<name>Core</name></project>'))
                lsp.command('openidea.java.updateProjectConfigurations', pom.as_uri())
                build(lsp)
            assert (maven / 'core/Core.class').read_text() == 'compiled by Maven', phase
            assert (maven / 'core.properties').is_file(), phase
            assert not (maven / 'gen/Gen.class').exists(), phase
            assert all(compiled(work, 'core', name) for name in ('core/Core', 'gen/Gen')), phase
            assert compiled(work, 'app', 'app/App') and not (project / 'app/target/classes/app').exists(), phase
        outputs = lsp.command('openidea.java.compilerOutputs')
        assert Path(outputs[str(maven)]).samefile(work / 'data/.openidea-classes/core/target/classes'), outputs
        classpath = lsp.command('java.project.getClasspaths', (project / 'app').as_uri(), '{"scope": "runtime"}')
        assert classpath['classpaths'][:2] == [str(project / 'app/target/classes'), str(maven)], classpath
    return check


def unredirected(project, lsp):
    # Core.java has an error here: only the bundle attaches the generated sources.
    lsp.request('java/buildWorkspace', True)
    assert (project / 'core/target/classes/core/Core.class').read_bytes()[:4] == b'\xca\xfe\xba\xbe'
    # As `mvn clean` leaves it, except for the generated sources.
    shutil.rmtree(project / 'core/target/classes')
    shutil.rmtree(project / 'app/target')


def owned(project, lsp):
    build(lsp)
    assert (project / 'core/target/classes/core/Core.class').read_bytes()[:4] == b'\xca\xfe\xba\xbe'
    assert '.openidea' not in (project / 'core/.project').read_text()


os.environ['JAVA_TOOL_OPTIONS'] = (os.environ.get('JAVA_TOOL_OPTIONS', '') +
                                  ' -Djava.import.generatesMetadataFilesAtProjectRoot=false')
with tempfile.TemporaryDirectory(prefix='openidea-output-') as temp:
    root = Path(temp).resolve()
    create(root / 'new/project')
    session(root / 'new', [str(bundle)], redirected(root / 'new'))
    print("OK a new import leaves Maven's classes alone")
    create(root / 'old/project')
    session(root / 'old', [], unredirected)
    session(root / 'old', [str(bundle)], redirected(root / 'old'))
    print('OK a workspace imported without the bundle moves its output')
    create(root / 'owned/project')
    write(root / 'owned/project/core/.project', '''<?xml version="1.0" encoding="UTF-8"?>
<projectDescription><name>core</name><comment></comment><projects></projects><buildSpec></buildSpec>
<natures></natures></projectDescription>''')
    session(root / 'owned', [str(bundle)], owned)
    print("OK a module's own .project is not given a link")
