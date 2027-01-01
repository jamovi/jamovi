//
// Copyright (C) 2016 Jonathon Love
//

#include "enginer.h"

#include <sstream>
#include <algorithm>
#include <exception>

#include <boost/filesystem.hpp>
#include <boost/algorithm/string/split.hpp>
#include <boost/algorithm/string/classification.hpp>

#include <boost/nowide/cstdlib.hpp>
#include <boost/nowide/fstream.hpp>
#include <boost/nowide/convert.hpp>

#include "readdf.h"
#include "dirs.h"
#include "utils.h"
#include "jamovi.pb.h"

#ifdef _WIN32
#include <Rembedded.h>  // UserBreak
#else
#include <R_ext/eventloop.h>  // R_wait_usec
#endif

// from R_ext/GraphicsDevice.h
extern "C" {
    LibExtern Rboolean R_interrupts_suspended;
    LibExtern int R_interrupts_pending;
}

#ifdef _WIN32
    const char *PATH_SEP = "\\";
    const char PATH_DELIM[] = ";";
#else
    const char *PATH_SEP = "/";
    const char PATH_DELIM[] = ";:";
#endif

using namespace std;
using namespace jamovi::coms;

RInside *EngineR::_rInside = NULL;

// suspends R's interrupts for as long as it exists. they're only allowed while
// the analysis itself is running (see Analysis$run() in jmvcore), so that
// things like saving the state are never interrupted
class SuspendInterrupts
{
public:
    SuspendInterrupts() : _previous(R_interrupts_suspended)
    {
        R_interrupts_suspended = static_cast<Rboolean>(1);
    }
    ~SuspendInterrupts()
    {
        R_interrupts_suspended = _previous;
    }
private:
    Rboolean _previous;
};

static bool isSafeIdentifier(const std::string &s)
{
    if (s.empty())
        return false;
    for (unsigned char c : s) {
        if ( ! isalnum(c) && c != '_')
            return false;
    }
    return true;
}

static bool isTruthy(const char *value)
{
    return value != NULL && std::string(value) == "1";
}

EngineR::EngineR()
{
    this->initR();
}

void EngineR::setPath(const std::string &path)
{
    _path = path;
}

Rcpp::Environment EngineR::create(const AnalysisRequest &analysis)
{
    RInside &rInside = *_rInside;
    static Rcpp::Function createInR = rInside.parseEvalNT("jmvcore::create");

    string options;
    analysis.options().SerializeToString(&options);
    Rcpp::RawVector optionsVec(options.size());
    copy(options.begin(), options.end(), optionsVec.begin());

    setLibPaths(analysis.ns());

    Rcpp::Environment ana = createInR(
        analysis.ns(),
        analysis.name(),
        optionsVec,
        analysis.instanceid(),
        analysis.analysisid(),
        analysis.revision());

    for (const AnalysisRequest &addon : analysis.addons()) {
        Rcpp::Environment addonR = create(addon);
        Rcpp::as<Rcpp::Function>(ana["addAddon"])(addonR);
    }

    return ana;
}

void EngineR::run(AnalysisRequest &analysis)
{
    SuspendInterrupts suspend;

    _current = analysis; // assigned so callbacks can access it

    if (_rInside == NULL)
        initR();

    RInside &rInside = *_rInside;

    Rcpp::Environment ana = create(analysis);

    setLibPaths(analysis.ns());

    bool COMPLETE = true;
    bool IN_PROGRESS = false;

    if (Rcpp::as<bool>(ana["errored"]))
    {
        sendResults(ana, COMPLETE);
        return;
    }

    if ( ! isSafeIdentifier(analysis.name()))
        throw std::invalid_argument("Invalid analysis name: '" + analysis.name() + "'");

    stringstream ss;
    ss.str("");
    ss << setfill('0') << setw(2);
    ss << analysis.analysisid();
    ss << " ";
    ss << analysis.name();
    string nameAndId = ss.str();

    bool requiresMissings = Rcpp::as<bool>(ana["requiresMissings"]);

    std::function<Rcpp::DataFrame(Rcpp::List)> readDatasetHeader;
    std::function<Rcpp::DataFrame(Rcpp::List)> readDataset;

    readDatasetHeader = std::bind(
        &EngineR::readDataset,
        this,
        analysis.sessionid(),
        analysis.instanceid(),
        std::placeholders::_1,
        true,
        requiresMissings);
    Rcpp::as<Rcpp::Function>(ana[".setReadDatasetHeaderSource"])(Rcpp::InternalFunction(readDatasetHeader));

    readDataset = std::bind(
        &EngineR::readDataset,
        this,
        analysis.sessionid(),
        analysis.instanceid(),
        std::placeholders::_1,
        false,
        requiresMissings);
    Rcpp::as<Rcpp::Function>(ana[".setReadDatasetSource"])(Rcpp::InternalFunction(readDataset));

    std::function<string()> statePath = std::bind(
        &EngineR::statePath,
        this,
        analysis.sessionid(),
        analysis.instanceid(),
        nameAndId);
    Rcpp::as<Rcpp::Function>(ana[".setStatePathSource"])(Rcpp::InternalFunction(statePath));

    std::function<Rcpp::List(const string &, const string &)> resourcesPath = std::bind(
        &EngineR::resourcesPath,
        this,
        analysis.sessionid(),
        analysis.instanceid(),
        nameAndId,
        std::placeholders::_1,
        std::placeholders::_2);
    Rcpp::as<Rcpp::Function>(ana[".setResourcesPathSource"])(Rcpp::InternalFunction(resourcesPath));

    std::function<SEXP(SEXP)> checkpoint = std::bind(
        &EngineR::checkpoint,
        this,
        std::placeholders::_1);
    Rcpp::as<Rcpp::Function>(ana[".setCheckpoint"])(Rcpp::InternalFunction(checkpoint));

    if (analysis.ns() == "Rj")
    {
        // Rj needs special access to this
        string datasetPath = _path + PATH_SEP + analysis.sessionid() + PATH_SEP + analysis.instanceid() + PATH_SEP + "buffer";
        rInside[".datasetPath"] = datasetPath;
    }

    Rcpp::Function setOptions = rInside.parseEvalNT("base::options");
    Rcpp::List optionsValues = setOptions(); // no args is a getter

    Rcpp::as<Rcpp::Function>(ana["init"])(Rcpp::Named("noThrow", true));

    if (Rcpp::as<bool>(ana["errored"]))
    {
        sendResults(ana, COMPLETE);
        setOptions(optionsValues);
        return;
    }

    if ( ! analysis.clearstate())
    {
        Rcpp::CharacterVector changed(analysis.changed().begin(), analysis.changed().end());
        Rcpp::as<Rcpp::Function>(ana[".load"])(changed);
    }

    Rcpp::as<Rcpp::Function>(ana["postInit"])(true);

    if (analysis.perform() == 5)  // SAVE
    {
        AnalysisResponse response;
        response.set_instanceid(analysis.instanceid());
        response.set_analysisid(analysis.analysisid());
        response.set_name(analysis.name());
        response.set_ns(analysis.ns());
        response.set_revision(analysis.revision());

        try
        {
            Rcpp::Function savePart = ana[".savePart"];
            savePart(
                Rcpp::Named("path", analysis.path()),
                Rcpp::Named("part", analysis.part()),
                Rcpp::Named("format", analysis.format()),
                Rcpp::Named("silent", true));

            response.set_status(AnalysisStatus::ANALYSIS_COMPLETE);
        }
        catch (const std::exception &e)
        {
            std::string message = e.what();
            response.mutable_error()->set_message(message);
            response.mutable_error()->set_cause(message);
            response.set_status(AnalysisStatus::ANALYSIS_ERROR);
        }

        std::string result;
        response.SerializeToString(&result);
        resultsReceived(result, true);
    }
    else if (Rcpp::as<bool>(ana["errored"]) || Rcpp::as<bool>(ana["complete"]))
    {
        sendResults(ana, COMPLETE);
        Rcpp::as<Rcpp::Function>(ana[".save"])();
    }
    else if (analysis.perform() == 0)   // INIT
    {
        sendResults(ana, COMPLETE);
        Rcpp::as<Rcpp::Function>(ana[".save"])();
    }
    else
    {
        Rcpp::Function run = ana["run"];
        bool shouldSend = Rcpp::as<bool>(run(Rcpp::Named("noThrow", true)));
        // shouldn't send if aborted by callback (for example)
        if ( ! shouldSend)
        {
            setOptions(optionsValues); // restore options
            return;
        }

        sendResults(ana, IN_PROGRESS);
        Rcpp::as<Rcpp::Function>(ana[".createImages"])(Rcpp::Named("noThrow", true));
        // if interrupted, there's no point sending the results. but we still
        // save, so the next request needn't repeat what's already been done
        if ( ! _checkForAbort())
            sendResults(ana, COMPLETE);
        Rcpp::as<Rcpp::Function>(ana[".save"])();
    }

    setOptions(optionsValues); // restore options
}

void EngineR::sendResults(Rcpp::Environment &ana, bool complete)
{
    Rcpp::Function serialize = ana["serialize"];
    SEXP results = serialize(complete);

    if (Rf_isNull(results))
    {
        std::cerr << "Results could not be serialized ... terminating\n";
        std::cerr.flush();
        std::exit(1);
    }
    else
    {
        Rcpp::RawVector vec = results;
        string raw(vec.begin(), vec.end());
        resultsReceived(raw, complete);
    }
}

void EngineR::setLibPaths(const std::string &moduleName)
{
    if ( ! isSafeIdentifier(moduleName))
        throw std::invalid_argument("Invalid module name: '" + moduleName + "'");

    char *cPath;
    string path;
    vector<string> sysR;
    vector<string> moduleR;

    cPath = boost::nowide::getenv("R_LIBS");
    if (cPath != NULL)
        path = cPath;

    boost::algorithm::split(sysR, path, boost::algorithm::is_any_of(PATH_DELIM), boost::algorithm::token_compress_on);

    cPath = boost::nowide::getenv("JAMOVI_MODULES_PATH");
    if (cPath != NULL)
        path = cPath;

    boost::algorithm::split(moduleR, path, boost::algorithm::is_any_of(PATH_DELIM), boost::algorithm::token_compress_on);

    bool suppressUserModules = isTruthy(boost::nowide::getenv("JAMOVI_SUPPRESS_USER_MODULES"));

    vector<string> libPaths;

    // pass the real (long) UTF-8 paths to R. modern R (UCRT, >= 4.2) handles
    // international characters in paths natively, so we no longer munge these
    // into 8.3 'blah~1' short paths
    if ( ! suppressUserModules)
        libPaths.push_back(Dirs::appDataDir() + "/modules/" + moduleName + "/R");

    for (auto &p : moduleR)
    {
        string base = makeAbsolute(p);
        libPaths.push_back(base + "/" + moduleName + "/R");
        libPaths.push_back(base + "/jmv/R");
        libPaths.push_back(base + "/base/R");
    }

    for (auto &p : sysR)
        libPaths.push_back(makeAbsolute(p));

    // build the character vector with its encoding explicitly marked UTF-8,
    // otherwise R may reinterpret the bytes in the native code page and fail
    // to find directories that contain international characters
    Rcpp::CharacterVector paths(libPaths.size());
    for (size_t i = 0; i < libPaths.size(); i++)
    {
        Rcpp::String s(libPaths[i]);
        s.set_encoding(CE_UTF8);
        paths[i] = s;
    }

    Rcpp::Function setLibPathsInR = _rInside->parseEvalNT("base::.libPaths");
    setLibPathsInR(paths);
}

void EngineR::setInterrupted(bool interrupted)
{
    // this is called from other threads, so can't call into R. it does what
    // ctrl+c does, and R acts on it when it next checks for interrupts
#ifdef _WIN32
    UserBreak = interrupted;
    if ( ! interrupted)
        R_interrupts_pending = 0;
#else
    R_interrupts_pending = interrupted;
#endif
}

bool EngineR::isInterruptible()
{
    // false while interrupts are suspended, i.e. while a package is loading, or
    // the state's being saved
    return ! R_interrupts_suspended;
}

SEXP EngineR::checkpoint(SEXP results)
{
    bool abort = _checkForAbort();

    if (abort)
        return Rcpp::CharacterVector("restart");

    if ( ! Rf_isNull(results)) {
        Rcpp::RawVector rawVec = Rcpp::as<Rcpp::RawVector>(results);
        std::string raw(rawVec.begin(), rawVec.end());
        resultsReceived(raw, false);
    }

    return R_NilValue;
}

Rcpp::DataFrame EngineR::readDataset(
    const string &sessionId,
    const string &instanceId,
    Rcpp::List columnsRequired,
    bool headerOnly,
    bool requiresMissings)
{
    if (_rInside == NULL)
        initR();

    string path = _path + PATH_SEP + sessionId + PATH_SEP + instanceId + PATH_SEP + "buffer";

    Rcpp::StringVector req(columnsRequired.size());
    int count = 0;
    for (SEXP sexp : columnsRequired)
        req[count++] = Rcpp::as<Rcpp::String>(sexp);

    return readDF(path, req, headerOnly, requiresMissings);
}

void EngineR::setCheckForAbortCB(std::function<bool()> check)
{
    _checkForAbort = check;
}

string EngineR::analysisDirPath(
    const string &sessionId,
    const string &instanceId,
    const string &analysisId)
{
    stringstream ss;
    ss << _path << "/" << sessionId << "/" << instanceId << "/" << analysisId;
    string path = ss.str();

    EngineR::createDirectories(path);

    return path;
}

std::string EngineR::statePath(
    const string &sessionId,
    const string &instanceId,
    const string &analysisId)
{
    return analysisDirPath(sessionId, instanceId, analysisId) + "/analysis";
}

Rcpp::List EngineR::resourcesPath(
    const string &sessionId,
    const string &instanceId,
    const string &analysisId,
    const string &elementId,
    const string &suffix)
{
    string rootPath = _path + "/" + sessionId + "/" + instanceId;
    string relPath = analysisId + "/resources";
    string fullPath = rootPath + "/" + relPath;

    EngineR::createDirectories(fullPath);

    fullPath += boost::filesystem::unique_path("/%%%%%%%%%%%%%%%%").generic_string();

    if (suffix != "")
        fullPath += "." + suffix;

    relPath = Utils::makeRelative(rootPath, fullPath);

    return Rcpp::List::create(
        Rcpp::Named("rootPath") = rootPath,
        Rcpp::Named("relPath") = relPath);
}

void EngineR::createDirectories(const string &path)
{
#ifdef _WIN32
    wstring wpath = boost::nowide::widen(path);
    boost::filesystem::path fpath = boost::filesystem::path(wpath);
#else
    boost::filesystem::path fpath = boost::filesystem::path(path);
#endif

    boost::filesystem::create_directories(fpath);
}

void EngineR::initR()
{
    boost::nowide::setenv("R_ENVIRON", "something-which-doesnt-exist", 1);
    boost::nowide::setenv("R_PROFILE", "something-which-doesnt-exist", 1);
    boost::nowide::setenv("R_PROFILE_USER", "something-which-doesnt-exist", 1);
    boost::nowide::setenv("R_ENVIRON_USER", "something-which-doesnt-exist", 1);
    boost::nowide::setenv("R_LIBS_SITE", "something-which-doesnt-exist", 1);
    boost::nowide::setenv("R_LIBS_USER", "something-which-doesnt-exist", 1);

#ifdef _WIN32
    // ensure C:\Windows\System32 is on the path
    // necessary for stan, because it invokes the compiler via cmd.exe
    string path;
    char *cPath = boost::nowide::getenv("PATH");
    if (cPath != NULL)
        path = cPath;
    path += ";C:\\Windows\\System32";
    boost::nowide::setenv("PATH", path.c_str(), 1);
#endif

    _rInside = new RInside();

#ifndef _WIN32
    // have Sys.sleep(), etc. check for interrupts every 100ms, rather than
    // only once they're finished. (under windows they always do)
    R_wait_usec = 100000;
#endif

    // fixes some unicode handling issues
#ifdef _WIN32
    _rInside->parseEvalQNT("Sys.setlocale('LC_ALL', '.UTF-8')\n");
#else
    _rInside->parseEvalQNT("Sys.setlocale('LC_ALL', 'en_US.UTF-8')\n");
#endif

    _rInside->parseEvalQNT("base::options(max.print=1000)\n");
    _rInside->parseEvalQNT("base::options(digits=4)\n");

    char *pandoc = boost::nowide::getenv("PANDOCHOME");

    if (pandoc != NULL)
    {
        Rcpp::Function sysSetenv = _rInside->parseEvalNT("Sys.setenv");
        sysSetenv(Rcpp::Named("RSTUDIO_PANDOC", std::string(pandoc)));
    }

    // define lockFunctions helper for locking down R functions
    _rInside->parseEvalQNT(""
        "lockFunctions <- function(package, names) {\n"
        "    ns <- base::.getNamespace(package)\n"
        "    for (name in names) {\n"
        "        if (base::exists(name, envir = ns, inherits = FALSE)) {\n"
        "            base::unlockBinding(name, ns)\n"
        "            local({\n"
        "                n <- name\n"
        "                ns[[n]] <- function(...)\n"
        "                    stop(paste0(n, '() is not permitted in jamovi R'), call. = FALSE)\n"
        "            })\n"
        "            base::lockBinding(name, ns)\n"
        "        }\n"
        "    }\n"
        "}\n"
    );

    // lock down package management functions
    _rInside->parseEvalQNT(""
        "lockFunctions('utils', c(\n"
        "    'install.packages',\n"
        "    'update.packages',\n"
        "    'download.packages',\n"
        "    'remove.packages'))\n");

    if (isTruthy(boost::nowide::getenv("JAMOVI_EXTRA_LOCKDOWN")))
    {
        _rInside->parseEvalQNT(""
            "lockFunctions('base', c(\n"
            "    'source',\n"
            "    'library',\n"
            "    'system',\n"
            "    'system2',\n"
            "    'shell',\n"
            "    'shell.exec',\n"
            "    'download.file',\n"
            "    'url'))\n");
    }

    setLibPaths("jmv");

#ifdef _WIN32
    // necessary on windows ...
    _rInside->parseEvalQNT("requireNamespace('Rcpp', quietly=TRUE)\n");
#endif

    // without this, on macOS, knitr tries to load X11
    _rInside->parseEvalQNT("env <- knitr::knit_global();env$CairoPNG <- grDevices::png\n");

    // change the interaction component separator to an asterisk
    _rInside->parseEvalQNT("sep <- rawToChar(as.raw(c(0x20, 0xE2, 0x9C, 0xBB, 0x20))); base::Encoding(sep) <- 'UTF-8'; options(jmvTermSep=sep); rm(list='sep')\n");

    // calls to methods functions on windows fail without this
    _rInside->parseEvalQNT("suppressPackageStartupMessages(library('methods'))");

    // preload jmv
    _rInside->parseEvalQNT("suppressPackageStartupMessages(requireNamespace('jmv'))");

    // preload jmvcore for formula validation
    _rInside->parseEvalQNT("suppressPackageStartupMessages(requireNamespace('jmvcore'))");

    // don't let analyses be interrupted while R is loading something
    //
    // R isn't written to be interrupted part way through these. the package, or
    // the object, is left empty, and R considers it loaded from then on. so an
    // interrupt which arrives during one waits until it's finished
    _rInside->parseEvalQNT(""
        "local({\n"
        "    # base is loaded as it's used too, so this has to be used once before\n"
        "    # lazyLoadDBfetch() can depend on it\n"
        "    base::suspendInterrupts(NULL)\n"
        "\n"
        "    for (name in c('loadNamespace', 'attachNamespace', 'lazyLoadDBfetch')) {\n"
        "        # the original keeps its name, because it appears in errors\n"
        "        env <- base::new.env(parent = base::baseenv())\n"
        "        base::assign(name, base::get(name, envir = base::baseenv()), envir = env)\n"
        "        code <- base::paste0('function(...) suspendInterrupts(', name, '(...))')\n"
        "        guarded <- base::eval(base::str2lang(code), env)\n"
        "\n"
        "        base::unlockBinding(name, base::baseenv())\n"
        "        base::assign(name, guarded, envir = base::baseenv())\n"
        "        base::lockBinding(name, base::baseenv())\n"
        "    }\n"
        "})\n"
    );

    // an interrupt can still arrive just before R stores an object it's loaded.
    // R loads it again the next time it's used, but gives a warning first, and
    // if anything catches that, the object can't be used from then on. so don't
    // signal that warning. (R calls this function to signal its own warnings)
    _rInside->parseEvalQNT(""
        "local({\n"
        "    name <- '.signalSimpleWarning'\n"
        "    text <- 'restarting interrupted promise evaluation'\n"
        "\n"
        "    env <- base::new.env(parent = base::baseenv())\n"
        "    base::assign(name, base::get(name, envir = base::baseenv()), envir = env)\n"
        "    base::assign('ignored', base::c(text, base::gettext(text, domain = 'R')), envir = env)\n"
        "    code <- 'function(msg, call) if ( ! (msg %in% ignored)) .signalSimpleWarning(msg, call)'\n"
        "    filtered <- base::eval(base::str2lang(code), env)\n"
        "\n"
        "    base::unlockBinding(name, base::baseenv())\n"
        "    base::assign(name, filtered, envir = base::baseenv())\n"
        "    base::lockBinding(name, base::baseenv())\n"
        "})\n"
    );

    // validate formulas for security
    //
    // these methods are where strings and calls become formulas. replacing them
    // covers as.formula() and reformulate() too, including the copies that
    // packages have already imported, because they dispatch to them. validation
    // happens before conversion, because the originals can evaluate their input
    //
    // existing formula objects aren't validated, because packages use functions
    // of their own choosing in the formulas they contain
    _rInside->parseEvalQNT(""
        "local({\n"
        "    stats <- base::asNamespace('stats')\n"
        "    original_as.formula <- stats$as.formula\n"
        "    original_formula.character <- stats$formula.character\n"
        "    original_formula.default <- stats$formula.default\n"
        "\n"
        "    # for jmvcore::asFormula(), which does its own validation\n"
        "    base::options(`.__jmv.original_as.formula` = function(object, env = parent.frame()) {\n"
        "        if (inherits(object, 'formula'))\n"
        "            object\n"
        "        else if (is.character(object))\n"
        "            original_formula.character(object, env)\n"
        "        else if (is.call(object))\n"
        "            original_formula.default(object, env)\n"
        "        else\n"
        "            original_as.formula(object, env)\n"
        "    })\n"
        "\n"
        "    replaceMethod <- function(class, method) {\n"
        "        name <- paste0('formula.', class)\n"
        "        base::unlockBinding(name, stats)\n"
        "        base::assign(name, method, envir = stats)\n"
        "        base::lockBinding(name, stats)\n"
        "        base::registerS3method('formula', class, method, envir = stats)\n"
        "    }\n"
        "\n"
        "    replaceMethod('character', function(x, env = parent.frame(), ...) {\n"
        "        for (expr in str2expression(x))\n"
        "            jmvcore::validateSafeFormula(expr)\n"
        "        original_formula.character(x, env, ...)\n"
        "    })\n"
        "\n"
        "    replaceMethod('default', function(x = NULL, env = parent.frame(), ...) {\n"
        "        if (is.character(x)) {\n"
        "            for (expr in str2expression(x))\n"
        "                jmvcore::validateSafeFormula(expr)\n"
        "        } else if (is.call(x)) {\n"
        "            jmvcore::validateSafeFormula(x)\n"
        "        }\n"
        "        original_formula.default(x, env, ...)\n"
        "    })\n"
        "})\n"
    );
}

string EngineR::makeAbsolute(const string &paths)
{
    vector<string> out;
    boost::algorithm::split(out, paths, boost::algorithm::is_any_of(PATH_DELIM), boost::algorithm::token_compress_on);

    stringstream result;
    string sep = "";

    boost::filesystem::path here = Dirs::exeDir();

    for (string &p : out)
    {
        boost::system::error_code ec;
        boost::filesystem::path path = p;
        path = boost::filesystem::canonical(path, here, ec);

        result << sep << path.generic_string();

#ifdef _WIN32
        sep = ";";
#else
        sep = ":";
#endif
    }

    return result.str();
}
