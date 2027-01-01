//
// Copyright (C) 2016 Jonathon Love
//

#include "engine.h"

#include <iostream>
#include <stdexcept>
#include <thread>
#include <mutex>
#include <chrono>
#include <cstdlib>
#include <cstring>

#include <boost/bind.hpp>

#include "host.h"
#include "enginer.h"
#include "exceptions.h"
#include "jamovi.pb.h"

using namespace std;
using namespace boost;
using namespace jamovi::coms;

// how many seconds an analysis has to stop, once it's been interrupted. under
// windows, R gives a program called with system() 5 seconds to finish, so it
// needs to be longer than that
static const int SECONDS_TO_STOP = 8;

Engine::Engine()
{
    _exiting = false;
    _interruptible = false;
    _runCount = 0;
    _headless = false;

    char *headless = std::getenv("JAMOVI_ENGINE_HEADLESS");
    if (headless != NULL && strcmp(headless, "1") == 0)
        _headless = true;

    char *heartbeatPath = std::getenv("JAMOVI_ENGINE_HEARTBEAT_PATH");
    if (heartbeatPath != NULL)
        _heartbeatPath = string(heartbeatPath);

    _reflection = _runningRequest.GetReflection();

    _coms = NULL;
    _R = new EngineR();
    _R->resultsReceived.connect(bind(&Engine::resultsReceived, this, _1, _2));
}

void Engine::setConnection(const string &con)
{
    _connPath = con;
}

void Engine::setPath(const string &path)
{
    _path = path;
    _R->setPath(path);
}

void Engine::start()
{

#ifdef JAMOVI_ENGINE_SUPPORT_LOCAL_SOCKETS
    if (_connPath.rfind("ipc://", 0) == 0)
        _coms = new ComsNN(); // nanomsg
    else
        _coms = new ComsDS();  // domain sockets
#else
    _coms = new ComsNN();
#endif

    _coms->connect(_connPath);

    // start the message loop thread
    thread t(&Engine::messageLoop, this);

    // start the thread which interrupts analyses
    thread w(&Engine::interruptLoop, this);

#ifndef _WIN32
    // this monitors the stdin, and ends the process when the stdin closes
    // i.e. when the server ends. this is just one of several mechanisms we
    // use to end the engine processes when the server finishes.
    // semPlot won't run correctly with this thread running, on windows
    // hence the #ifndef ... who knows why.
    thread u;
    if ( ! _headless)
        u = thread(&Engine::monitorStdinLoop, this);

    // we don't worry about the heartbeat on windows
    thread v;
    if (_heartbeatPath != "")
        v = thread(&Engine::heartbeat, this, _heartbeatPath);
#endif

    // locks for sharing between threads
    unique_lock<mutex> lock(_mutex, std::defer_lock);

    std::function<bool()> checkForAbort;
    checkForAbort = std::bind(&Engine::isNewAnalysisWaiting, this);
    _R->setCheckForAbortCB(checkForAbort);

    while (true)
    {
        lock.lock(); // lock to access _waitingRequest

        while (_waitingRequest.analysisid() == 0)
        {
            // wait for notification from message loop
            cv_status res;
            res = _condition.wait_for(lock, chrono::milliseconds(250));
            if ( ! _headless)
                periodicChecks();
            if (res == cv_status::timeout)
                continue;
        }

        _runningRequest.Clear();
        _reflection->Swap(&_runningRequest, &_waitingRequest);

        lock.unlock();

        // if a new request arrives, it interrupts this one
        setInterruptible(true);
        _R->run(_runningRequest);
        setInterruptible(false);

        _runningRequest.Clear();
    }

    t.join();
    w.join();
}

void Engine::periodicChecks()
{
    // suicide if parent is running
    if (Host::isOrphan())
        terminate();
}

void Engine::terminate()
{
    _exiting = true;
    _coms->close();
    std::exit(0);
}

bool Engine::isNewAnalysisWaiting()
{
    // called from the main loop
    lock_guard<mutex> lock(_mutex);
    return _waitingRequest.analysisid() != 0;
}

void Engine::setInterruptible(bool interruptible)
{
    // called from the main loop
    lock_guard<mutex> lock(_mutex);
    _interruptible = interruptible;
    if (interruptible)
        _runCount++;
    else
        _R->setInterrupted(false);
    _interruptCondition.notify_all();
}

void Engine::interruptLoop()
{
    // runs in its own thread, and interrupts the running analysis when a new
    // request is waiting. packages occasionally swallow an interrupt, and carry
    // on. so we repeat it until the analysis stops, but leave time between
    // for on.exit()s, etc. to clean up
    //
    // some calculations never check for interrupts. if it still hasn't stopped
    // after a while, we end the process. the server starts another, and sends
    // the request again
    unique_lock<mutex> lock(_mutex);
    int secondsIgnored = 0;

    while (true)
    {
        // the main loop checks for this too, but only between analyses. so
        // without this, a long one would carry on after jamovi had closed
        if (_interruptible && ! _headless && Host::isOrphan())
            std::_Exit(0);  // R's busy, so there's no cleaning up

        if (_interruptible && _waitingRequest.analysisid() != 0)
        {
            _R->setInterrupted(true);
            int run = _runCount;
            bool stopped = _interruptCondition.wait_for(lock, chrono::seconds(1), [this, run] {
                return ! _interruptible || _runCount != run;
            });

            // while interrupts are suspended, it's not ignoring them. and it's
            // no time to end the process, because it could be saving
            if (stopped || ! _R->isInterruptible())
                secondsIgnored = 0;
            else
                secondsIgnored++;

            // when headless, it's not the server that's running us, and the
            // request mightn't be sent again
            if (secondsIgnored >= SECONDS_TO_STOP && ! _headless)
            {
                std::cerr << "Analysis could not be interrupted ... terminating\n";
                std::cerr.flush();
                std::_Exit(1);  // R's busy, so there's no cleaning up
            }
        }
        else
        {
            _interruptCondition.wait_for(lock, chrono::seconds(1));
        }
    }
}

void Engine::resultsReceived(const string &results, bool complete)
{
    _coms->send(results, complete);
}

void Engine::messageLoop()
{
    // message loop runs in its own thread

    while (_exiting == false)
    {
        AnalysisRequest request;

        try
        {
            request = _coms->read();
        }
        catch (const NoConnectionException &e)
        {
            // the connection to the server has dropped, most likely because
            // it is shutting down. exit cleanly rather than allowing the
            // exception to escape this thread and abort the process (SIGABRT).
            if ( ! _exiting)
                terminate();
            break;
        }

        if (request.restartengines())
        {
            terminate();
        }
        else
        {
            lock_guard<mutex> lock(_mutex);
            _condition.notify_all();
            _waitingRequest.CopyFrom(request);
            _interruptCondition.notify_all();
        }
    }
}

#ifndef _WIN32
#include <cerrno>
#include <chrono>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

void Engine::monitorStdinLoop()
{
#ifndef _WIN32
    // this uses read(), rather than cin, because under macOS cin holds the
    // lock on stdin while it's waiting. R's Sys.sleep() calls fileno(stdin),
    // which waits for that same lock, and so would never return
    char buffer[256];
    ssize_t n;

    do
        n = read(STDIN_FILENO, buffer, sizeof(buffer));
    while (n > 0 || (n < 0 && errno == EINTR));

    terminate();
#endif
}

void Engine::heartbeat(const std::string &path)
{
#ifndef _WIN32
    chrono::milliseconds duration(1000);
    int fd = open(path.c_str(),
                  O_WRONLY|O_CREAT|O_NOCTTY|O_NONBLOCK,
                  0666);

    while (_exiting == false)
    {
        futimens(fd, nullptr);
        this_thread::sleep_for(duration);
    }

    close(fd);
#endif
}
