// LLM maintained
/**
 * Native WebGPU via Google Dawn (port of https://github.com/fips-libs/fips-dawn):
 *
 * - command 'fibs dawn install|uninstall' clones Dawn into the fibs sdks
 *   directory and builds it in debug and release mode as a shared library
 * - interface target 'webgpu_dawn' with the include path for <webgpu/webgpu.h>
 *   and the Dawn shared library (the build mode matches the active config)
 * - on Windows, a cmake step copies webgpu_dawn.dll into the dist directory
 *   when a target which uses 'webgpu_dawn' is built
 *
 * The target is only defined on Windows, macOS and Linux. For Emscripten,
 * use the emdawnwebgpu port instead.
 */
import { Builder, Config, Configurer, log, Project, util } from 'jsr:@floooh/fibs@^1';
import { green } from 'jsr:@std/fmt@^1/colors';

const DAWN_URL = 'https://dawn.googlesource.com/dawn';
const TARGET_NAME = 'webgpu_dawn';

type Mode = 'Debug' | 'Release';

export function configure(c: Configurer) {
    c.addCommand({ name: 'dawn', help: cmdHelp, run: cmdRun });
    c.addCmakeCodeInjector({ name: 'dawn-copy-dll', fn: copyDllCmakeCode });
}

export function build(b: Builder) {
    if (!(b.isWindows() || b.isMacOS() || b.isLinux())) {
        return;
    }
    const dawnDir = dawnSdkDir(b.sdkDir());
    const mode = cmakeMode(b.activeConfig());
    const buildDir = dawnBuildDir(dawnDir, mode);
    b.addTarget(TARGET_NAME, 'interface', (t) => {
        t.addIncludeDirectories([`${dawnDir}/include`, `${buildDir}/gen/include`]);
        if (b.isWindows()) {
            // link with the import library, the DLL is copied by copyDllCmakeCode()
            t.addLibraries([`${buildDir}/src/dawn/native/${mode}/webgpu_dawn.lib`]);
        } else {
            const ext = b.isMacOS() ? 'dylib' : 'so';
            t.addLibraries([`${buildDir}/src/dawn/native/libwebgpu_dawn.${ext}`]);
        }
    });
}

function dawnSdkDir(sdkDir: string): string {
    return `${sdkDir}/dawn`;
}

function dawnBuildDir(dawnDir: string, mode: Mode): string {
    return `${dawnDir}/out/${mode}`;
}

function cmakeMode(config: Config): Mode {
    return config.buildMode === 'debug' ? 'Debug' : 'Release';
}

// Windows needs webgpu_dawn.dll next to the executable. The copy is a dependency
// of the interface target, so it only runs when a target which uses Dawn is built.
function copyDllCmakeCode(project: Project, config: Config): string {
    if (config.platform !== 'windows' || project.findTarget(TARGET_NAME) === undefined) {
        return '';
    }
    const mode = cmakeMode(config);
    const dll = `${dawnBuildDir(dawnSdkDir(project.sdkDir()), mode)}/${mode}/webgpu_dawn.dll`;
    return [
        `add_custom_target(webgpu_dawn_copy_dll COMMAND \${CMAKE_COMMAND} -E copy_if_different "${dll}" "${project.distDir(config.name)}")`,
        `add_dependencies(${TARGET_NAME} webgpu_dawn_copy_dll)`,
        '',
    ].join('\n');
}

function cmdHelp() {
    log.helpCmd([
        'dawn install',
        'dawn uninstall',
    ], 'install and manage the Google Dawn SDK (native WebGPU)');
}

async function cmdRun(project: Project, args: string[]) {
    switch (args[1]) {
        case 'install':
            await install(project);
            break;
        case 'uninstall':
            uninstall(project);
            break;
        case undefined:
            throw new Error("expected a subcommand (run 'fibs help dawn')");
        default:
            throw new Error(`unknown subcommand '${args[1]}' (run 'fibs help dawn')`);
    }
}

async function install(project: Project) {
    if (!project.isHostWindows() && !await project.tool('ninja').exists()) {
        throw new Error('ninja is needed to build Dawn');
    }
    const dawnDir = dawnSdkDir(project.sdkDir());
    await fetchDawn(project, dawnDir);
    for (const mode of ['Debug', 'Release'] as Mode[]) {
        await cmakeGenerate(project, dawnDir, mode);
    }
    for (const mode of ['Debug', 'Release'] as Mode[]) {
        await cmakeBuild(dawnDir, mode);
    }
    log.info(green('done.'));
}

async function fetchDawn(project: Project, dawnDir: string) {
    if (util.dirExists(dawnDir)) {
        log.info(`Dawn sources already cloned to ${dawnDir}`);
        return;
    }
    log.section(`cloning Dawn to ${dawnDir}`);
    // NOTE: no submodules needed, DAWN_FETCH_DEPENDENCIES fetches only the required ones
    const res = await util.runCmd('git', {
        args: ['clone', '--depth=1', DAWN_URL, dawnDir],
        cwd: util.ensureDir(project.sdkDir()),
    });
    if (res.exitCode !== 0) {
        throw new Error(`cloning Dawn to ${dawnDir} failed`);
    }
}

async function cmakeGenerate(project: Project, dawnDir: string, mode: Mode) {
    log.section(`generating Dawn ${mode} build files`);
    const platformArgs = project.isHostWindows()
        ? ['-DDAWN_ENABLE_D3D11=OFF', '-DDAWN_ENABLE_VULKAN=OFF']
        : ['-G', 'Ninja'];
    await cmake([
        ...platformArgs,
        '-S', dawnDir,
        '-B', dawnBuildDir(dawnDir, mode),
        `-DCMAKE_BUILD_TYPE=${mode}`,
        '-DCMAKE_OSX_DEPLOYMENT_TARGET=12.0',
        '-DDAWN_FETCH_DEPENDENCIES=ON',
        // shared library avoids C++ stdlib link dependencies in the user project
        '-DDAWN_BUILD_MONOLITHIC_LIBRARY=SHARED',
        '-DDAWN_BUILD_SAMPLES=OFF',
        '-DDAWN_BUILD_TESTS=OFF',
        '-DDAWN_ENABLE_NULL=OFF',
        '-DDAWN_BUILD_PROTOBUF=OFF',
        '-DDAWN_ENABLE_SPIRV_VALIDATION=OFF',
        '-DDAWN_ENABLE_DESKTOP_GL=OFF',
        '-DDAWN_ENABLE_OPENGLES=OFF',
        '-DDAWN_USE_GLFW=OFF',
        // load d3dcompiler_47.dll from the system, not from the exe directory
        '-DDAWN_FORCE_SYSTEM_COMPONENT_LOAD=ON',
        '-DTINT_BUILD_CMD_TOOLS=OFF',
        '-DTINT_BUILD_GLSL_VALIDATOR=OFF',
        '-DTINT_BUILD_TESTS=OFF',
    ]);
}

async function cmakeBuild(dawnDir: string, mode: Mode) {
    log.section(`building Dawn ${mode}`);
    await cmake(['--build', dawnBuildDir(dawnDir, mode), '--config', mode]);
}

async function cmake(args: string[]) {
    const res = await util.runCmd('cmake', { args });
    if (res.exitCode !== 0) {
        throw new Error(`cmake failed with exit code ${res.exitCode}`);
    }
}

function uninstall(project: Project) {
    const dawnDir = dawnSdkDir(project.sdkDir());
    if (!util.dirExists(dawnDir)) {
        log.warn('Dawn SDK not installed, nothing to do.');
        return;
    }
    if (log.ask(`Delete directory ${dawnDir}?`, false)) {
        log.info(`deleting ${dawnDir}...`);
        Deno.removeSync(dawnDir, { recursive: true });
        log.info(green('done.'));
    } else {
        log.info('nothing to do.');
    }
}
