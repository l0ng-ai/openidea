"""Run with Java 25 on PATH: maven-java8.py /path/to/jdtls /path/to/jdk8 /path/to/jdk21."""
import os
from pathlib import Path
import sys
import tempfile
from xml.etree import ElementTree

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'jvm-inspect/tests'))
from jdtls_harness import launch_jdtls, stop_jdtls

home, jdk8, jdk21 = [Path(arg).resolve() for arg in sys.argv[1:]]
bundle = Path(__file__).resolve().parents[1] / 'openidea-java-usages.jar'
settings = {'java': {'configuration': {'runtimes': [
    {'name': 'JavaSE-1.8', 'path': str(jdk8), 'default': True},
    {'name': 'JavaSE-21', 'path': str(jdk21)},
]}, 'import': {'gradle': {'enabled': False}}}}


def pom(directory, content):
    (directory / 'pom.xml').write_text(f'''<project xmlns="http://maven.apache.org/POM/4.0.0">
<modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>{directory.name}</artifactId>
<version>1</version>{content}</project>''')


def module(root, name, level, source, options='', version='3.15.0'):
    directory = root / name
    sources = directory / 'src/main/java'
    sources.mkdir(parents=True)
    (sources / f'{name}.java').write_text(source)
    pom(directory, f'''<build><plugins><plugin><groupId>org.apache.maven.plugins</groupId>
<artifactId>maven-compiler-plugin</artifactId><version>{version}</version>
<configuration><source>{level}</source><target>{level}</target>{options}</configuration>
</plugin></plugins></build>''')


def containers(work):
    return {file.parent.name.removeprefix('example-'): entry.get('path').split('/')[-1]
            for file in (work / 'data').rglob('.classpath')
            for entry in ElementTree.parse(file).findall('classpathentry')
            if entry.get('path', '').startswith('org.eclipse.jdt.launching.JRE_CONTAINER')}


def check(work, baseline=None):
    project = work / 'project'
    module(project, 'Legacy', '1.8', 'import javax.xml.bind.JAXBException; public class Legacy { JAXBException error; }',
           version='3.1')
    module(project, 'Modern', '21', 'import java.util.List; public class Modern { String first(List<String> items) { return items.getFirst(); } }')
    module(project, 'Compact', '1.8', 'public class Compact {}',
           '<compilerArgs><arg>-profile</arg><arg>compact3</arg></compilerArgs>')
    module(project, 'Processor', '1.8', 'public class Processor {}',
           '<compilerArgument>-Aconfig=my-profile</compilerArgument>')
    module(project, 'Encoding', '1.8', 'public class Encoding {}')
    (project / 'Encoding/.settings').mkdir()
    (project / 'Encoding/.settings/org.eclipse.core.resources.prefs').write_text('encoding/<project>=UTF-8\n')
    module(project, 'Switch', '21', 'public class Switch {}')
    modules = ''.join(f'<module>{child.name}</module>' for child in sorted(project.iterdir()))
    pom(project, f'<packaging>pom</packaging><modules>{modules}</modules>')
    uri = project.as_uri()
    process, lsp = launch_jdtls(home, work)
    try:
        response = lsp.request('initialize', {
            'processId': os.getpid(), 'rootUri': uri, 'capabilities': {},
            'workspaceFolders': [{'name': project.name, 'uri': uri}],
            'initializationOptions': {'settings': settings, 'bundles': [] if baseline is None else [str(bundle)]}})
        assert 'result' in response, response
        lsp.notify('initialized', {})
        lsp.wait_event(lambda event: event.get('method') == 'language/status' and
                       event['params'].get('type') == 'ServiceReady', 120, 'Maven import')
        if baseline is None:
            return containers(work)
        for phase in ('import', 'reload'):
            if phase == 'reload':
                switch = project / 'Switch/pom.xml'
                switch.write_text(switch.read_text().replace('>21<', '>1.8<'))
                lsp.command('openidea.java.updateProjectConfigurations', *(file.as_uri() for file in project.glob('*/pom.xml')))
            build = lsp.request('java/buildWorkspace', True)
            current = containers(work)
            print(phase, current)
            assert current['Legacy'] == current['Processor'] == current['Encoding'] == 'JavaSE-1.8', current
            assert current['Modern'] == 'JavaSE-21', current
            assert current['Switch'] == ('JavaSE-21' if phase == 'import' else 'JavaSE-1.8'), current
            assert current['Compact'] == baseline['Compact'], current
            for name in ('Legacy', 'Modern'):
                output = work / 'data/.openidea-classes' / name / 'target/classes' / f'{name}.class'
                assert output.is_file(), (phase, name, build)
                assert b'Unresolved compilation problem' not in output.read_bytes(), (phase, name, build)
            assert build.get('result') == 1, (phase, build)
            print(f'{phase}: JAXB and List.getFirst() compiled')
    finally:
        stop_jdtls(process, lsp)


os.environ['JAVA_TOOL_OPTIONS'] = (os.environ.get('JAVA_TOOL_OPTIONS', '') +
                                  ' -Djava.import.generatesMetadataFilesAtProjectRoot=false')
with tempfile.TemporaryDirectory(prefix='openidea-java8-') as temp:
    root = Path(temp).resolve()
    original = check(root / 'baseline')
    print('unmodified JDT LS', original)
    check(root / 'patched', original)
