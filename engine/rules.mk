# Everything the engine build shares. Included by both Makefile.in (the template
# configure fills in) and Makefile (the checked-in default for Windows), which
# only hold configuration.

ifeq ($(OS),Windows_NT)
	os = Windows
else
	UNAME_S := $(shell uname -s)
	ifeq ($(UNAME_S),Linux)
		os = Linux
	endif
	ifeq ($(UNAME_S),Darwin)
		os = OSX
	endif
endif

SRCDIR ?= $(dir $(firstword $(MAKEFILE_LIST)))
COMMON = ../server/jamovi/common
PROTO_DIR = $(SRCDIR)/../server/jamovi/server
TARGET = jamovi-engine

BASE_MODULE_PATH ?= $(SRCDIR)/../../modules/base/R
MKDIR ?= mkdir -p

INCLUDES += \
	-I. \
	-I$(SRCDIR)/../../include \
	-I$(SRCDIR)/../../../include \
	-I$(SRCDIR)/$(COMMON) \
	-I$(R_HOME)/include \
	-I$(BASE_MODULE_PATH)/RInside/include \
	-I$(BASE_MODULE_PATH)/Rcpp/include \
	-I/usr/share/R/include

# --- platforms ---------------------------------------------------------------

ifeq ($(os),OSX)

CXX = clang++
CXXSTD = c++11
BINDIR ?= MacOS
R_HOME ?= $(SRCDIR)/../../../Frameworks/R.framework/Versions/Current/Resources
MFLAGS += -mmacosx-version-min=10.13
CXXFLAGS += -std=$(CXXSTD) $(MFLAGS)
LDFLAGS += \
	-L$(SRCDIR)/../../../Frameworks \
	-L$(R_HOME)/lib \
	-L$(BASE_MODULE_PATH)/RInside/lib \
	-L/usr/local/lib \
	-lboost_filesystem \
	-lboost_system \
	-framework Foundation

else ifeq ($(os),Linux)

CXXSTD = c++11
BINDIR ?= bin
R_HOME ?= $(SRCDIR)/../../../lib/R
R_PATH ?= $$ORIGIN/../lib  $$ORIGIN/../Resources/modules/base/R/RInside/lib
CXXFLAGS += -std=$(CXXSTD)
LDFLAGS += \
	-L$(R_HOME)/lib \
	-L$(BASE_MODULE_PATH)/RInside/lib \
	-lboost_filesystem \
	-lpthread \
	$(foreach rp,$(R_PATH),-Wl,-rpath,'$(rp)') \
	$(foreach p,$(LIBDIR),-L$(p))

else # Windows

CXXSTD = c++17
BINDIR ?= bin
R_HOME ?= $(SRCDIR)/../../../Frameworks/R
INCLUDES += -IC:/nanomsg/include

# what protobuf needs when linked statically; the order matters
ABSL_LIBS = \
	-labsl_log_internal_check_op -labsl_die_if_null -labsl_log_internal_conditions \
	-labsl_log_internal_message -labsl_examine_stack -labsl_log_internal_format \
	-labsl_log_internal_nullguard -labsl_log_internal_structured_proto \
	-labsl_log_internal_proto -labsl_log_internal_log_sink_set -labsl_log_sink \
	-labsl_log_entry -labsl_flags_internal -labsl_flags_marshalling -labsl_flags_reflection \
	-labsl_flags_private_handle_accessor -labsl_flags_commandlineflag \
	-labsl_flags_commandlineflag_internal -labsl_flags_config -labsl_flags_program_name \
	-labsl_log_initialize -labsl_log_internal_globals -labsl_log_globals \
	-labsl_vlog_config_internal -labsl_log_internal_fnmatch -labsl_raw_hash_set -labsl_hash \
	-labsl_city -labsl_low_level_hash -labsl_hashtablez_sampler -labsl_random_distributions \
	-labsl_random_seed_sequences -labsl_random_internal_pool_urbg \
	-labsl_random_internal_randen -labsl_random_internal_randen_hwaes \
	-labsl_random_internal_randen_hwaes_impl -labsl_random_internal_randen_slow \
	-labsl_random_internal_platform -labsl_random_internal_seed_material -lbcrypt \
	-labsl_random_seed_gen_exception -labsl_statusor -labsl_status -labsl_cord \
	-labsl_cordz_info -labsl_cord_internal -labsl_cordz_functions -labsl_exponential_biased \
	-labsl_cordz_handle -labsl_crc_cord_state -labsl_crc32c -labsl_crc_internal \
	-labsl_crc_cpu_detect -labsl_leak_check -labsl_bad_optional_access -labsl_strerror \
	-labsl_str_format_internal -labsl_synchronization -labsl_graphcycles_internal \
	-labsl_kernel_timeout_internal -labsl_stacktrace -labsl_symbolize -ldbghelp \
	-labsl_debugging_internal -labsl_demangle_internal -labsl_demangle_rust \
	-labsl_decode_rust_punycode -labsl_utf8_for_code_point -labsl_malloc_internal \
	-labsl_tracing_internal -labsl_time -labsl_civil_time -labsl_time_zone \
	-labsl_bad_variant_access -lutf8_validity -lutf8_range -labsl_strings \
	-labsl_strings_internal -labsl_string_view -labsl_base -ladvapi32 -labsl_spinlock_wait \
	-labsl_int128 -labsl_throw_delegate -labsl_raw_logging_internal -labsl_log_severity

# _WIN32_WINNT is for SHGetKnownFolderPath
CXXFLAGS += \
	-std=$(CXXSTD) \
	-DUNICODE \
	"-D_WIN32_WINNT=_WIN32_WINNT_VISTA" \
	"-DWIN32_LEAN_AND_MEAN" \
	"-fpermissive"
LDFLAGS += \
	-L$(R_HOME)/bin/x64 \
	-L$(BASE_MODULE_PATH)/RInside/lib/x64 \
	-LC:/rtools45/x86_64-w64-mingw32.static.posix/lib \
	-LC:/nanomsg/lib \
	-lboost_filesystem-mt-x64 \
	-lboost_system-mt-x64 \
	-lboost_nowide-mt-x64 \
	-lbcrypt \
	-lprotobuf $(ABSL_LIBS)

# embed the manifest that sets the process active code page to UTF-8
WINRES = engine/jamovi-engine.res.o

endif

LDFLAGS += -lR -lnanomsg -lprotobuf -lRInside

# --- sources -----------------------------------------------------------------

# finds files relative to SRCDIR, in the given directory and one level below it
find_srcs = $(subst $(SRCDIR)/,,$(wildcard $(SRCDIR)/$(1)/$(2) $(SRCDIR)/$(1)/*/$(2)))

CPP_OBJS := $(patsubst %,%.o,$(call find_srcs,engine,*.cpp) $(call find_srcs,$(COMMON),*.cpp))
ifeq ($(os),OSX)
M_OBJS := $(patsubst %,%.o,$(call find_srcs,$(COMMON),*.m))
endif

OBJS = jamovi.pb.cc.o $(CPP_OBJS) $(WINRES) $(M_OBJS)

# --- rules -------------------------------------------------------------------

# creates the target's directory (an empty MKDIR means they already exist)
make_dir = $(if $(MKDIR),$(MKDIR) $(@D))

$(TARGET): $(OBJS)
	$(make_dir)
	$(CXX) -o $@ $^ $(CXXFLAGS) $(LDFLAGS)

jamovi.pb.cc: $(PROTO_DIR)/jamovi.proto
	protoc --cpp_out=. --proto_path=$(PROTO_DIR) $(PROTO_DIR)/jamovi.proto

jamovi.pb.cc.o: jamovi.pb.cc
	$(make_dir)
	$(CXX) -c -o $@ $< $(CXXFLAGS) $(INCLUDES)

$(CPP_OBJS): %.o: $(SRCDIR)/%
	$(make_dir)
	$(CXX) -c -o $@ $< $(CXXFLAGS) $(INCLUDES)

$(M_OBJS): %.o: $(SRCDIR)/%
	$(make_dir)
	$(CXX) -c -o $@ $< $(MFLAGS) $(INCLUDES)

engine/%.res.o: $(SRCDIR)/engine/%.rc $(SRCDIR)/engine/%.manifest
	$(make_dir)
	windres -I $(<D) -i $< -o $@ -O coff

all: $(TARGET)

clean:
	rm -f $(TARGET) $(OBJS) jamovi.pb.cc jamovi.pb.h

install:
	$(if $(MKDIR),$(MKDIR) $(DESTDIR)$(PREFIX)/$(BINDIR))
	cp $(TARGET) $(DESTDIR)$(PREFIX)/$(BINDIR)

.PHONY: clean all install
