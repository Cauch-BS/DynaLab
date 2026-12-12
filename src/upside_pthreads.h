#ifndef UPSIDE_PTHREADS_H
#define UPSIDE_PTHREADS_H

// Portable stand-ins for the OpenMP constructs used by Upside, for builds where OpenMP is not
// available but C++11 threads are (currently: Emscripten with -pthread, i.e. __EMSCRIPTEN_PTHREADS__).
// Native builds never include this header and keep using OpenMP unchanged.
//
//   #pragma omp parallel for schedule(static,1)  ->  upside_threads::ThreadTeam::run(n, body)
//   #pragma omp critical [(name)]                ->  std::lock_guard on a named std::mutex
//
// It also provides SpinTeam, an intra-replica fork/join team used only by this build: when a run has
// a single replica, the spare threads split InteractionGraph::compute_edges across edge blocks.
//
// Thread count, mirroring libgomp: OMP_NUM_THREADS from the environment if it is a positive
// integer, otherwise std::thread::hardware_concurrency().  The team never uses more threads than
// there are tasks.  If a worker thread cannot be created (with Emscripten's
// PTHREAD_POOL_SIZE_STRICT=2 this is what happens when the pre-spawned Web Worker pool is
// exhausted), the team silently shrinks to the threads it did get; with zero workers the loop
// runs serially on the calling thread.

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <cstdlib>
#include <exception>
#include <functional>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>

namespace upside_threads {

inline int requested_num_threads() {
    const char* env = std::getenv("OMP_NUM_THREADS");
    if(env) {
        int n = std::atoi(env);
        if(n > 0) return n;
    }
    int hw = int(std::thread::hardware_concurrency());
    return hw > 0 ? hw : 1;
}

// Equivalent of the unnamed `#pragma omp critical`.
inline std::mutex& unnamed_critical_mutex() {
    static std::mutex m;
    return m;
}

// Equivalent of `#pragma omp critical (hdf5_write_access)`.
inline std::mutex& hdf5_write_access_mutex() {
    static std::mutex m;
    return m;
}

// Persistent team of worker threads executing `for(i=0;i<n;++i) body(i)` with OpenMP
// schedule(static,1) assignment: worker t runs i = t, t+T, t+2T, ...  run() returns only after
// every iteration finished (the implicit barrier at the end of an OpenMP parallel-for).  The
// calling thread does not execute iterations itself; it only waits.  Under Emscripten this keeps
// the main runtime thread blocked in a futex wait, where it services the file-system and stdout
// calls that worker threads proxy to it, instead of making them wait behind a long computation.
class ThreadTeam {
  public:
    ThreadTeam(): generation(0), n_pending(0), stopping(false), n_task(0) {}
    ThreadTeam(const ThreadTeam&) = delete;
    ThreadTeam& operator=(const ThreadTeam&) = delete;

    ~ThreadTeam() {
        {
            std::lock_guard<std::mutex> lk(mtx);
            stopping = true;
        }
        cv_start.notify_all();
        for(auto& t: workers) t.join();
    }

    // Number of worker threads currently alive.
    int size() const { return int(workers.size()); }

    void run(int n, const std::function<void(int)>& body) {
        if(n <= 0) return;
        int want = std::min(n, requested_num_threads());
        ensure_workers(want);
        int T = std::min(want, int(workers.size()));

        if(T <= 1) {
            // Serial fallback: same iteration order as a single OpenMP thread.
            for(int i=0; i<n; ++i) body(i);
            return;
        }

        {
            std::lock_guard<std::mutex> lk(mtx);
            task = &body;
            n_task = n;
            n_active = T;
            n_pending = T;
            errors.assign(T, std::exception_ptr());
            ++generation;
        }
        cv_start.notify_all();
        {
            std::unique_lock<std::mutex> lk(mtx);
            cv_done.wait(lk, [&]{ return n_pending == 0; });
            task = nullptr;
        }
        // An exception escaping an OpenMP parallel region terminates the program; here we rethrow
        // the first one (lowest worker index) on the calling thread instead.
        for(auto& e: errors) if(e) std::rethrow_exception(e);
    }

  private:
    std::vector<std::thread> workers;
    std::mutex mtx;
    std::condition_variable cv_start, cv_done;
    unsigned long generation;
    int n_pending;
    int n_active = 0;
    bool stopping;
    const std::function<void(int)>* task = nullptr;
    int n_task;
    std::vector<std::exception_ptr> errors;

    void ensure_workers(int want) {
        while(int(workers.size()) < want) {
            int idx = int(workers.size());
            try {
                workers.emplace_back([this, idx]{ worker_loop(idx); });
            } catch(...) {
                break;  // no more threads available (e.g. Web Worker pool exhausted)
            }
        }
    }

    void worker_loop(int idx) {
        unsigned long seen = 0;
        for(;;) {
            const std::function<void(int)>* f;
            int n, T;
            {
                std::unique_lock<std::mutex> lk(mtx);
                cv_start.wait(lk, [&]{ return stopping || generation != seen; });
                if(stopping) return;
                seen = generation;
                f = task; n = n_task; T = n_active;
            }
            if(idx < T) {
                try {
                    for(int i=idx; i<n; i+=T) (*f)(i);
                } catch(...) {
                    errors[idx] = std::current_exception();
                }
                std::lock_guard<std::mutex> lk(mtx);
                if(--n_pending == 0) cv_done.notify_one();
            }
        }
    }
};


// ---------------------------------------------------------------------------------------------
// Intra-replica fork/join team (no OpenMP counterpart: the native build runs one replica on one
// thread).  Used for loops whose iterations write disjoint outputs, so the result is bit-identical
// to the serial loop regardless of which thread runs which chunk (no reductions are split).
//
// The calling ("owner") thread participates; helpers claim chunks with a CAS on a 64-bit ticket
// (job id << 32 | next chunk), so a helper that wakes up late can never run a chunk of a job that
// has already finished.  Helpers spin briefly between jobs (fork/join latency matters: there are
// ~10 parallel loops per force evaluation) and then sleep on a condition variable.
// ---------------------------------------------------------------------------------------------
class SpinTeam {
  public:
    typedef void (*ChunkFn)(void* ctx, int chunk);

    explicit SpinTeam(int n_helpers): ticket(0), n_done(0), n_sleeping(0), stopping(false) {
        for(int i=0; i<n_helpers; ++i) {
            try {
                helpers.emplace_back([this]{ helper_loop(); });
            } catch(...) {
                break;  // Web Worker pool exhausted: run with the helpers we got
            }
        }
    }

    ~SpinTeam() {
        {
            std::lock_guard<std::mutex> lk(mtx);
            stopping.store(true);
        }
        cv.notify_all();
        for(auto& t: helpers) t.join();
    }

    int n_threads() const { return 1 + int(helpers.size()); }

    // Calls fn(ctx, c) for every c in [0, n_chunks); returns when all are done.
    void run(int n_chunks, ChunkFn fn, void* ctx) {
        if(n_chunks <= 0) return;
        uint32_t id = uint32_t(ticket.load(std::memory_order_relaxed) >> 32) + 1u;
        Job& job = jobs[id & 1u];
        job.fn = fn; job.ctx = ctx; job.n_chunks = n_chunks;
        n_done.store(0, std::memory_order_relaxed);
        ticket.store(uint64_t(id) << 32, std::memory_order_seq_cst);   // publish
        if(n_sleeping.load(std::memory_order_seq_cst) > 0) {
            std::lock_guard<std::mutex> lk(mtx);
            cv.notify_all();
        }
        work_on(id, job);
        while(n_done.load(std::memory_order_acquire) < n_chunks) {}
    }

  private:
    struct Job { ChunkFn fn = nullptr; void* ctx = nullptr; int n_chunks = 0; };
    Job jobs[2];
    std::atomic<uint64_t> ticket;
    std::atomic<int> n_done;
    std::atomic<int> n_sleeping;
    std::atomic<bool> stopping;
    std::mutex mtx;
    std::condition_variable cv;
    std::vector<std::thread> helpers;

    void work_on(uint32_t id, const Job& job) {
        uint64_t t = ticket.load(std::memory_order_acquire);
        for(;;) {
            if(uint32_t(t >> 32) != id) return;
            uint32_t c = uint32_t(t);
            if(int(c) >= job.n_chunks) return;
            if(ticket.compare_exchange_weak(t, t + 1u, std::memory_order_acq_rel, std::memory_order_acquire)) {
                job.fn(job.ctx, int(c));
                n_done.fetch_add(1, std::memory_order_release);
                t = ticket.load(std::memory_order_acquire);
            }
        }
    }

    void helper_loop() {
        uint32_t seen = 0;
        for(;;) {
            uint32_t id;
            int spins = 0;
            while((id = uint32_t(ticket.load(std::memory_order_acquire) >> 32)) == seen) {
                if(stopping.load(std::memory_order_relaxed)) return;
                if(++spins > (1<<16)) {
                    std::unique_lock<std::mutex> lk(mtx);
                    n_sleeping.fetch_add(1, std::memory_order_seq_cst);
                    while(!stopping.load() && uint32_t(ticket.load(std::memory_order_seq_cst) >> 32) == seen)
                        cv.wait(lk);
                    n_sleeping.fetch_sub(1, std::memory_order_seq_cst);
                    spins = 0;
                }
            }
            seen = id;
            work_on(id, jobs[id & 1u]);
        }
    }
};

// The intra-replica team of the calling thread, or nullptr (then loops run serially).
inline SpinTeam*& current_spin_team() {
    static thread_local SpinTeam* team = nullptr;
    return team;
}

// Run body(begin, end) over [0, n) in chunks of `chunk` (a multiple of the caller's stride), on
// the calling thread's intra-replica team if there is one and the loop is big enough.
template <typename F>
inline void parallel_ranges(int n, int chunk, F& body) {
    SpinTeam* team = current_spin_team();
    if(!team || team->n_threads() < 2 || n < 2*chunk) { body(0, n); return; }
    struct Ctx { F* body; int n; int chunk; };
    Ctx ctx = {&body, n, chunk};
    team->run((n + chunk - 1) / chunk, [](void* p, int c) {
        Ctx& x = *static_cast<Ctx*>(p);
        int b = c * x.chunk;
        int e = std::min(x.n, b + x.chunk);
        (*x.body)(b, e);
    }, &ctx);
}

// Gives the calling thread an intra-replica team with n_threads-1 helpers for the lifetime of the
// object (no team if n_threads < 2).
class ScopedSpinTeam {
  public:
    explicit ScopedSpinTeam(int n_threads): prev(current_spin_team()) {
        if(n_threads > 1) {
            team.reset(new SpinTeam(n_threads - 1));
            current_spin_team() = team.get();
        }
    }
    ~ScopedSpinTeam() { current_spin_team() = prev; }
    ScopedSpinTeam(const ScopedSpinTeam&) = delete;
    ScopedSpinTeam& operator=(const ScopedSpinTeam&) = delete;
  private:
    SpinTeam* prev;
    std::unique_ptr<SpinTeam> team;
};

}  // namespace upside_threads

#endif
