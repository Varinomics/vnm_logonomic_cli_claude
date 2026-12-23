cmake_minimum_required(VERSION 3.25)
cmake_policy(SET CMP0141 NEW)
set(CMAKE_MSVC_DEBUG_INFORMATION_FORMAT "$<$<CONFIG:Debug,RelWithDebInfo>:Embedded>")
# A build that adds this package as a subproject sets the normal variable
# LOGONOMIC_CLI_ADDON_EMBEDDED. That build owns the cache, try_compile()
# settings, the SDK and testing (the SDK's docs/package_contract.md,
# "Embedded build"), so only a standalone build sets them up here.
if(NOT LOGONOMIC_CLI_ADDON_EMBEDDED)
    set(CMAKE_FASTBUILD_CAPTURE_SYSTEM_ENV OFF CACHE BOOL "Do not capture the configure environment" FORCE)
    list(APPEND CMAKE_TRY_COMPILE_PLATFORM_VARIABLES CMAKE_FASTBUILD_CAPTURE_SYSTEM_ENV)
endif()
if(POLICY CMP0168)
    cmake_policy(SET CMP0168 NEW)
elseif(CMAKE_GENERATOR STREQUAL "FASTBuild")
    message(FATAL_ERROR "FASTBuild package builds require direct FetchContent population (CMP0168).")
endif()

project(logonomic_cli_claude VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
if(LOGONOMIC_CLI_ADDON_EMBEDDED)
    if(NOT TARGET logonomic_cli_addon_sdk::sdk)
        message(FATAL_ERROR
            "The embedding build must add the Logonomic CLI add-on SDK before this package.")
    endif()
else()
    set(LOGONOMIC_CLI_ADDON_SDK_SOURCE "" CACHE PATH "Local Logonomic CLI add-on SDK source override")
    set(LOGONOMIC_CLI_ADDON_SDK_BUILD_TESTS OFF CACHE BOOL "" FORCE)
    if(LOGONOMIC_CLI_ADDON_SDK_SOURCE)
        add_subdirectory("${LOGONOMIC_CLI_ADDON_SDK_SOURCE}" "${CMAKE_CURRENT_BINARY_DIR}/sdk")
    else()
        include(FetchContent)
        FetchContent_Declare(logonomic_sdk_source
            GIT_REPOSITORY https://github.com/Varinomics/vnm_logonomic_cli_addon.git
            GIT_TAG master
            GIT_SHALLOW TRUE
            SOURCE_SUBDIR sdk/logonomic_cli_addon_sdk)
        FetchContent_MakeAvailable(logonomic_sdk_source)
    endif()
endif()

include(cmake/claude_observation_dependency.cmake)

function(claude_target target)
    target_link_libraries(${target} PRIVATE logonomic_cli_addon_sdk::sdk)
    logonomic_cli_addon_sdk_configure_target(${target})
endfunction()

add_library(claude_native_context STATIC src/claude_native_context.cpp src/claude_config_directory.cpp)
claude_target(claude_native_context)
if(WIN32)
    target_link_libraries(claude_native_context PRIVATE advapi32 normaliz)
elseif(APPLE)
    find_library(CLAUDE_CORE_FOUNDATION CoreFoundation REQUIRED)
    target_link_libraries(claude_native_context PRIVATE "${CLAUDE_CORE_FOUNDATION}")
else()
    find_path(CLAUDE_UNISTRING_INCLUDE_DIR uninorm.h REQUIRED)
    find_library(CLAUDE_UNISTRING_LIBRARY unistring REQUIRED)
    target_include_directories(claude_native_context PRIVATE "${CLAUDE_UNISTRING_INCLUDE_DIR}")
    target_link_libraries(claude_native_context PRIVATE "${CLAUDE_UNISTRING_LIBRARY}")
endif()

add_library(claude_quota_windows STATIC src/claude_quota_windows.cpp)
claude_target(claude_quota_windows)
target_include_directories(claude_quota_windows PUBLIC src)

add_library(claude_provider STATIC
    src/claude_chat.cpp
    src/claude_conversation.cpp src/claude_cost.cpp
    src/claude_accounts.cpp src/claude_launcher.cpp src/claude_launcher_approval.cpp
    src/claude_lifecycle.cpp
    src/claude_preparation.cpp src/claude_probes.cpp src/claude_resume.cpp src/claude_sessions.cpp src/claude_usage.cpp
    src/claude_usage_summary.cpp src/claude_wake.cpp)
claude_target(claude_provider)
target_include_directories(claude_provider PUBLIC src)
target_link_libraries(claude_provider PUBLIC logonomic_cli_addon_sdk::sdk
    logonomic_cli_addon_sdk::filesystem_observer
    PRIVATE claude_native_context claude_quota_windows)
add_executable(claude_adapter src/adapter.cpp)
target_compile_definitions(claude_adapter PRIVATE LOGONOMIC_CLI_ADDON_ADAPTER_VERSION="${PROJECT_VERSION}")
target_link_libraries(claude_adapter PRIVATE claude_provider)
claude_target(claude_adapter)
add_executable(claude_helper src/claude_helper.cpp)
target_link_libraries(claude_helper PRIVATE claude_provider)
claude_target(claude_helper)
add_executable(claude_launch_bridge src/claude_launch_bridge.cpp)
claude_target(claude_launch_bridge)
logonomic_cli_addon_add_bounded_https()
add_library(claude_quota_direct STATIC src/claude_quota_direct.cpp src/claude_quota_http.cpp)
claude_target(claude_quota_direct)
target_link_libraries(claude_quota_direct PRIVATE claude_native_context claude_quota_windows
    logonomic_cli_addon_sdk::bounded_https)
target_include_directories(claude_quota_direct PUBLIC src)
target_link_libraries(claude_launch_bridge PRIVATE claude_quota_direct)
if(WIN32)
    target_link_libraries(claude_quota_direct PRIVATE advapi32)
endif()
if(MINGW)
    # The bridge's Windows entry point is wmain, which MinGW links only with
    # -municode.
    target_link_options(claude_launch_bridge PRIVATE -municode)
endif()

logonomic_cli_addon_package_platform(CLAUDE_PLATFORM)
set(CLAUDE_EXECUTABLE_SUFFIX "${CMAKE_EXECUTABLE_SUFFIX}")
configure_file(package/logonomic-cli-addon.json.in generated/logonomic-cli-addon.json @ONLY)
set(CLAUDE_QTBASE_SOURCE "" CACHE PATH "qtbase source matching the selected runtime (notices)")
set(CLAUDE_RUNTIME_NOTICES_DIRECTORY "" CACHE PATH "External runtime notices by library filename")
set(CLAUDE_LINUX_RUNTIME_MATERIAL "" CACHE FILEPATH "Selected Qt/runtime input provenance")
get_target_property(claude_sdk_source logonomic_cli_addon_sdk::sdk SOURCE_DIR)
logonomic_cli_addon_add_qt_package(claude_package logonomic.cli.claude CLAUDE_PACKAGE_DIRECTORY
    ADAPTER claude_adapter HELPERS claude_helper claude_launch_bridge
    QTBASE_SOURCE "${CLAUDE_QTBASE_SOURCE}"
    RUNTIME_NOTICES "${CLAUDE_RUNTIME_NOTICES_DIRECTORY}"
    LINUX_RUNTIME_MATERIAL "${CLAUDE_LINUX_RUNTIME_MATERIAL}"
    EXTRA_FILES LICENSE notices/LICENSE
        "${claude_sdk_source}/runtime/session_chat_native_endpoint.mjs"
            assets/claude-hooks/scripts/session_chat_native_endpoint.mjs
    INDEX_ARGUMENTS
        --third-party assets/claude.svg notices/lobe_icons_mit.txt provenance/lobe_icons.json)

# Everything below is the package's own test suite, which only its standalone
# build configures; an embedding build stages the package and stops here.
if(LOGONOMIC_CLI_ADDON_EMBEDDED)
    return()
endif()

include(CTest)
option(LOGONOMIC_CLI_ADDON_LARGE_DATA_TESTS
    "Register full-size usage history and capacity regressions" OFF)
if(BUILD_TESTING)
    add_executable(claude_cost_tests tests/claude_cost_tests.cpp)
    claude_target(claude_cost_tests)
    target_link_libraries(claude_cost_tests PRIVATE claude_provider)
    add_dependencies(claude_cost_tests claude_package)
    add_test(NAME claude_cost_tests COMMAND claude_cost_tests "${CLAUDE_PACKAGE_DIRECTORY}")
    set_tests_properties(claude_cost_tests PROPERTIES TIMEOUT 60 LABELS "quota;usage;packaged-adapter")
    add_executable(claude_resume_tests tests/claude_resume_tests.cpp)
    claude_target(claude_resume_tests)
    target_link_libraries(claude_resume_tests PRIVATE claude_provider)
    add_dependencies(claude_resume_tests claude_package)
    add_test(NAME claude_resume_tests COMMAND claude_resume_tests "${CLAUDE_PACKAGE_DIRECTORY}")
    set_tests_properties(claude_resume_tests PROPERTIES TIMEOUT 60 LABELS "resume;packaged-adapter")
    add_test(NAME claude_resume_filesystem_tests
        COMMAND claude_resume_tests "${CLAUDE_PACKAGE_DIRECTORY}" --filesystem)
    set_tests_properties(claude_resume_filesystem_tests PROPERTIES
        TIMEOUT 60 SKIP_RETURN_CODE 77 LABELS "resume;filesystem-fixture")
    add_executable(claude_conversation_tests tests/claude_conversation_tests.cpp)
    target_link_libraries(claude_conversation_tests PRIVATE claude_provider)
    claude_target(claude_conversation_tests)
    if(WIN32)
        target_link_libraries(claude_conversation_tests PRIVATE advapi32)
    endif()
    add_test(NAME claude_conversation_tests COMMAND claude_conversation_tests)
    set_tests_properties(claude_conversation_tests PROPERTIES TIMEOUT 30)
    add_executable(claude_quota_direct_tests tests/claude_quota_direct_tests.cpp)
    claude_target(claude_quota_direct_tests)
    target_link_libraries(claude_quota_direct_tests PRIVATE claude_quota_direct claude_provider)
    add_test(NAME claude_quota_direct_tests COMMAND claude_quota_direct_tests)
    set_tests_properties(claude_quota_direct_tests PROPERTIES TIMEOUT 30 LABELS "quota")
    add_test(NAME claude_quota_direct_filesystem_tests COMMAND claude_quota_direct_tests --filesystem)
    set_tests_properties(claude_quota_direct_filesystem_tests PROPERTIES
        TIMEOUT 30 SKIP_RETURN_CODE 77 LABELS "quota;filesystem-fixture")
    add_executable(claude_session_declaration_tests tests/claude_session_declaration_tests.cpp)
    claude_target(claude_session_declaration_tests)
    add_dependencies(claude_session_declaration_tests claude_package)
    add_test(NAME claude_session_declaration_tests
        COMMAND claude_session_declaration_tests "${CLAUDE_PACKAGE_DIRECTORY}")
    set_tests_properties(claude_session_declaration_tests PROPERTIES
        TIMEOUT 30 LABELS "packaged-adapter;session-declarations")
    add_executable(claude_continuation_tests tests/claude_continuation_tests.cpp)
    target_link_libraries(claude_continuation_tests PRIVATE claude_provider)
    claude_target(claude_continuation_tests)
    add_test(NAME claude_continuation_tests COMMAND claude_continuation_tests)
    set_tests_properties(claude_continuation_tests PROPERTIES TIMEOUT 120 LABELS "protocol;continuation")
    add_executable(claude_chat_tests tests/claude_chat_tests.cpp)
    target_link_libraries(claude_chat_tests PRIVATE claude_provider)
    claude_target(claude_chat_tests)
    add_dependencies(claude_chat_tests claude_package)
    find_program(CLAUDE_NODE_EXECUTABLE node)
    add_test(NAME claude_chat_tests COMMAND claude_chat_tests "${CLAUDE_NODE_EXECUTABLE}"
        "${CLAUDE_PACKAGE_DIRECTORY}/assets/claude-hooks/scripts/logonomic-chat.cjs")
    set_tests_properties(claude_chat_tests PROPERTIES TIMEOUT 30 LABELS "protocol;session-chat")
    add_executable(claude_contract_tests tests/claude_contract_tests.cpp)
    target_link_libraries(claude_contract_tests PRIVATE claude_provider)
    claude_target(claude_contract_tests)
    add_dependencies(claude_contract_tests claude_package)
    add_test(NAME claude_contract_tests COMMAND claude_contract_tests "${CLAUDE_PACKAGE_DIRECTORY}")
    add_test(NAME claude_resume_preparation_tests COMMAND claude_contract_tests --resume-preparation)
    add_test(NAME claude_event_diagnostic_tests
        COMMAND claude_contract_tests "${CLAUDE_PACKAGE_DIRECTORY}" --event-diagnostics)
    set_tests_properties(claude_event_diagnostic_tests PROPERTIES TIMEOUT 60)
    add_test(NAME claude_reply_contract_tests
        COMMAND claude_contract_tests "${CLAUDE_PACKAGE_DIRECTORY}" --reply-evidence)
    add_test(NAME claude_launcher_approval_tests COMMAND claude_contract_tests --launcher-approval)
    add_test(NAME claude_context_state_tests COMMAND claude_contract_tests --context-state)
    add_executable(claude_execution_context_tests tests/claude_execution_context_tests.cpp)
    target_link_libraries(claude_execution_context_tests PRIVATE claude_provider)
    claude_target(claude_execution_context_tests)
    add_test(NAME claude_execution_context_tests COMMAND claude_execution_context_tests)
    add_executable(claude_model_tests tests/claude_model_tests.cpp)
    target_link_libraries(claude_model_tests PRIVATE claude_provider)
    claude_target(claude_model_tests)
    add_test(NAME claude_model_tests COMMAND claude_model_tests)
    set_tests_properties(claude_model_tests PROPERTIES TIMEOUT 30)
    add_test(NAME claude_quota_tests COMMAND claude_contract_tests --quota)
    set_tests_properties(claude_quota_tests PROPERTIES TIMEOUT 30 LABELS "quota")
    set_tests_properties(claude_launcher_approval_tests PROPERTIES TIMEOUT 30 LABELS "launcher-approval")
    add_executable(claude_fake_vnmctl tests/claude_fake_vnmctl.cpp)
    claude_target(claude_fake_vnmctl)
    add_executable(claude_fake_cli tests/claude_fake_cli.cpp)
    add_dependencies(claude_contract_tests claude_fake_cli)
    target_compile_definitions(claude_contract_tests PRIVATE
        CLAUDE_SELECTION_PROBE_PROGRAM="$<TARGET_FILE:claude_fake_cli>")
    claude_target(claude_fake_cli)
    if(WIN32)
        target_link_libraries(claude_fake_cli PRIVATE shell32)
    endif()
    if(MINGW)
        # The fixture uses wmain so delivery checks retain the wide CRT argv.
        target_link_options(claude_fake_cli PRIVATE -municode)
    endif()
    add_executable(claude_initial_prompt_delivery_tests tests/claude_initial_prompt_delivery_tests.cpp)
    target_link_libraries(claude_initial_prompt_delivery_tests PRIVATE claude_provider)
    claude_target(claude_initial_prompt_delivery_tests)
    add_test(NAME claude_initial_prompt_delivery_tests
        COMMAND claude_initial_prompt_delivery_tests "$<TARGET_FILE:claude_fake_cli>")
    find_package(Python3 COMPONENTS Interpreter REQUIRED)
    add_test(NAME claude_helper_tests COMMAND "${Python3_EXECUTABLE}"
        "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_helper_tests.py"
        "$<TARGET_FILE:claude_helper>" "$<TARGET_FILE:claude_fake_vnmctl>"
        "${CLAUDE_PACKAGE_DIRECTORY}/adapter/claude_adapter${CLAUDE_EXECUTABLE_SUFFIX}"
        "${CLAUDE_PACKAGE_DIRECTORY}/assets/claude-hooks/scripts/logonomic-hook-relay.cjs" --skip-reply)
    add_test(NAME claude_context_helper_tests COMMAND "${Python3_EXECUTABLE}"
        "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_helper_tests.py"
        "$<TARGET_FILE:claude_helper>" "$<TARGET_FILE:claude_fake_vnmctl>"
        "${CLAUDE_PACKAGE_DIRECTORY}/adapter/claude_adapter${CLAUDE_EXECUTABLE_SUFFIX}"
        "${CLAUDE_PACKAGE_DIRECTORY}/assets/claude-hooks/scripts/logonomic-hook-relay.cjs"
        --context-only)
    add_test(NAME claude_execution_helper_tests COMMAND "${Python3_EXECUTABLE}"
        "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_helper_tests.py"
        "$<TARGET_FILE:claude_helper>" "$<TARGET_FILE:claude_fake_vnmctl>"
        "$<TARGET_FILE:claude_adapter>"
        "${CMAKE_CURRENT_SOURCE_DIR}/package/assets/claude-hooks/scripts/logonomic-hook-relay.cjs"
        --execution-only)
    add_test(NAME claude_reply_helper_tests COMMAND "${Python3_EXECUTABLE}"
        "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_helper_tests.py"
        "$<TARGET_FILE:claude_helper>" "$<TARGET_FILE:claude_fake_vnmctl>"
        "${CLAUDE_PACKAGE_DIRECTORY}/adapter/claude_adapter${CLAUDE_EXECUTABLE_SUFFIX}"
        "${CLAUDE_PACKAGE_DIRECTORY}/assets/claude-hooks/scripts/logonomic-hook-relay.cjs"
        --reply-only)
    add_test(NAME claude_package_validation COMMAND logonomic_cli_addon_validate
        "${CLAUDE_PACKAGE_DIRECTORY}" --platform "${CLAUDE_PLATFORM}")
    add_test(NAME claude_package_conformance COMMAND logonomic_cli_addon_conformance
        "${CLAUDE_PACKAGE_DIRECTORY}")
    add_test(NAME claude_native_mod_tests COMMAND "${Python3_EXECUTABLE}"
        "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_native_mod_tests.py"
        --assets "${CLAUDE_PACKAGE_DIRECTORY}/assets")
    set_tests_properties(claude_native_mod_tests PROPERTIES TIMEOUT 120 SKIP_RETURN_CODE 77 LABELS "native-claude")
    if(CLAUDE_NODE_EXECUTABLE)
        add_test(NAME claude_mod_source_tests COMMAND "${CLAUDE_NODE_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_mod_source_tests.mjs"
            "${CMAKE_CURRENT_SOURCE_DIR}/package/assets/claude-hooks/hooks/wake.js"
            "${CMAKE_CURRENT_SOURCE_DIR}/package/assets/claude-wake-dispatch/hooks/submit.js")
        set_tests_properties(claude_mod_source_tests PROPERTIES TIMEOUT 30)
        add_test(NAME claude_wake_transport_tests COMMAND "${CLAUDE_NODE_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_wake_transport_tests.cjs"
            "${CMAKE_CURRENT_SOURCE_DIR}/package/assets/claude-hooks/scripts/logonomic-wake.cjs")
        set_tests_properties(claude_wake_transport_tests PROPERTIES TIMEOUT 30)
        add_test(NAME claude_hook_contract_tests COMMAND "${CLAUDE_NODE_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_hook_tests.mjs"
            "${CMAKE_CURRENT_SOURCE_DIR}/package/assets/claude-hooks/scripts/logonomic-hook-relay.cjs")
        add_test(NAME claude_context_hook_tests COMMAND "${CLAUDE_NODE_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_context_hook_tests.mjs"
            "${CMAKE_CURRENT_SOURCE_DIR}/package/assets/claude-hooks/hooks/wake.js")
        set_tests_properties(claude_context_hook_tests PROPERTIES TIMEOUT 30)
        add_test(NAME claude_model_hook_tests COMMAND "${CLAUDE_NODE_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_model_hook_tests.mjs"
            "${CMAKE_CURRENT_SOURCE_DIR}/package/assets/claude-hooks/hooks/wake.js")
        set_tests_properties(claude_model_hook_tests PROPERTIES TIMEOUT 30)
        add_test(NAME claude_activation_hook_tests COMMAND "${CLAUDE_NODE_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_activation_hook_tests.mjs"
            "${CMAKE_CURRENT_SOURCE_DIR}/package/assets/claude-hooks/hooks/wake.js"
            "${CMAKE_CURRENT_SOURCE_DIR}/package/assets/claude-wake-dispatch/hooks/submit.js")
        set_tests_properties(claude_activation_hook_tests PROPERTIES TIMEOUT 30)
        add_test(NAME claude_chat_hook_tests COMMAND "${CLAUDE_NODE_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_chat_hook_tests.mjs"
            "${CLAUDE_PACKAGE_DIRECTORY}/assets/claude-hooks/hooks/wake.js"
            "${CLAUDE_PACKAGE_DIRECTORY}/assets/claude-hooks/scripts/logonomic-chat.cjs")
        set_tests_properties(claude_chat_hook_tests PROPERTIES TIMEOUT 30)
    else()
        message(WARNING "Node is unavailable: claude_hook_contract_tests cannot qualify this package and will fail. Use BUILD_TESTING=OFF for a package-only build.")
        add_test(NAME claude_hook_contract_tests COMMAND "${CMAKE_COMMAND}" -E false)
        set_tests_properties(claude_hook_contract_tests PROPERTIES LABELS "missing-test-dependency")
    endif()
    set_tests_properties(claude_contract_tests claude_package_validation claude_package_conformance
        claude_hook_contract_tests claude_helper_tests claude_context_helper_tests claude_context_state_tests
        claude_execution_context_tests claude_execution_helper_tests
        claude_reply_contract_tests claude_reply_helper_tests
        claude_initial_prompt_delivery_tests PROPERTIES TIMEOUT 120)
endif()
if(BUILD_TESTING)
    add_executable(claude_usage_cache_tests tests/claude_usage_cache_tests.cpp)
    target_link_libraries(claude_usage_cache_tests PRIVATE
        claude_provider logonomic_cli_addon_sdk::test_support)
    claude_target(claude_usage_cache_tests)
    add_dependencies(claude_usage_cache_tests claude_package)
    add_test(NAME claude_usage_cache_tests
        COMMAND claude_usage_cache_tests "${CLAUDE_PACKAGE_DIRECTORY}")
    set_tests_properties(claude_usage_cache_tests PROPERTIES TIMEOUT 180 LABELS "usage;cache;packaged-adapter")
    if(LOGONOMIC_CLI_ADDON_LARGE_DATA_TESTS)
        add_test(NAME claude_usage_large_data_tests
            COMMAND claude_usage_cache_tests "${CLAUDE_PACKAGE_DIRECTORY}" --large-data)
        set_tests_properties(claude_usage_large_data_tests PROPERTIES
            TIMEOUT 180 LABELS "usage;cache;large-data")
    endif()
    add_executable(claude_usage_host_tests tests/claude_usage_host_tests.cpp)
    target_link_libraries(claude_usage_host_tests PRIVATE claude_provider)
    claude_target(claude_usage_host_tests)
    add_dependencies(claude_usage_host_tests claude_package)
    add_test(NAME claude_usage_host_tests COMMAND claude_usage_host_tests "${CLAUDE_PACKAGE_DIRECTORY}")
    set_tests_properties(claude_usage_host_tests PROPERTIES TIMEOUT 180 LABELS "usage;cache;packaged-adapter")
    add_executable(claude_usage_summary_tests tests/claude_usage_summary_tests.cpp)
    target_link_libraries(claude_usage_summary_tests PRIVATE claude_provider)
    claude_target(claude_usage_summary_tests)
    add_dependencies(claude_usage_summary_tests claude_package)
    add_test(NAME claude_usage_summary_tests
        COMMAND claude_usage_summary_tests "${CLAUDE_PACKAGE_DIRECTORY}")
    set_tests_properties(claude_usage_summary_tests PROPERTIES TIMEOUT 120 LABELS "usage;packaged-adapter")
endif()

option(LOGONOMIC_CLI_ADDON_RECIPE_TESTS
    "Register isolated package rebuild regressions (requires Python 3)" OFF)
if(BUILD_TESTING AND LOGONOMIC_CLI_ADDON_RECIPE_TESTS)
    # Exercise this repository's actual producer, never a substitute packaging
    # implementation. The isolated nested configure uses this same SDK source;
    # it does not change the owned master dependency or edit an installed package.
    find_package(Python3 COMPONENTS Interpreter REQUIRED)
    get_target_property(_membership_sdk_source logonomic_cli_addon_sdk::sdk SOURCE_DIR)
    add_test(NAME claude_package_membership
        COMMAND "${Python3_EXECUTABLE}" "${_membership_sdk_source}/cmake/package_membership_tests.py"
            "--source=${CMAKE_CURRENT_SOURCE_DIR}" "--sdk=${_membership_sdk_source}"
            "--cmake=${CMAKE_COMMAND}" "--target=claude_package" "--package-id=logonomic.cli.claude"
            "--generator=${CMAKE_GENERATOR}" "--config=$<CONFIG>" "--build-type=${CMAKE_BUILD_TYPE}"
            "--generator-platform=${CMAKE_GENERATOR_PLATFORM}" "--toolset=${CMAKE_GENERATOR_TOOLSET}"
            "--toolchain=${CMAKE_TOOLCHAIN_FILE}" "--compiler=${CMAKE_CXX_COMPILER}"
            "--make-program=${CMAKE_MAKE_PROGRAM}" "--prefix-path=${CMAKE_PREFIX_PATH}"
            "--validator=$<TARGET_FILE:logonomic_cli_addon_validate>" "--platform=${CLAUDE_PLATFORM}")
    set_tests_properties(claude_package_membership PROPERTIES
        TIMEOUT 1800 RESOURCE_LOCK cli_addon_recipe_rebuild LABELS "cli-addon;delivery;recipe;owning-path")
endif()
# Contract and recipe tests must not be confused with real native qualification.
if(BUILD_TESTING)
    add_test(NAME claude_account_profiles_nfc_tests COMMAND "${Python3_EXECUTABLE}" -B
        "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_account_profiles_tests.py"
        "${CLAUDE_PACKAGE_DIRECTORY}/adapter/$<TARGET_FILE_NAME:claude_adapter>" nfc)
endif()
if(WIN32 AND BUILD_TESTING)
    foreach(mode IN ITEMS sensitive unicode)
        add_test(NAME claude_account_profiles_${mode}_tests COMMAND "${Python3_EXECUTABLE}" -B
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/claude_account_profiles_tests.py"
            "${CLAUDE_PACKAGE_DIRECTORY}/adapter/$<TARGET_FILE_NAME:claude_adapter>" "${mode}")
    endforeach()
    set_tests_properties(claude_account_profiles_sensitive_tests PROPERTIES SKIP_RETURN_CODE 77)
    add_executable(claude_native_path_tests tests/claude_native_path_tests.cpp)
    target_link_libraries(claude_native_path_tests PRIVATE
        claude_provider logonomic_cli_addon_sdk::test_support advapi32)
    claude_target(claude_native_path_tests)
    add_dependencies(claude_native_path_tests claude_package)
    add_test(NAME claude_native_path_tests COMMAND claude_native_path_tests "${CLAUDE_PACKAGE_DIRECTORY}")
    add_test(NAME claude_native_resume_path_tests
        COMMAND claude_native_path_tests "${CLAUDE_PACKAGE_DIRECTORY}" --resume)
    add_test(NAME claude_native_export_path_tests
        COMMAND claude_native_path_tests "${CLAUDE_PACKAGE_DIRECTORY}" --export)
    set_tests_properties(claude_native_path_tests PROPERTIES TIMEOUT 120 LABELS "usage;filesystem;packaged-adapter")
    set_tests_properties(claude_native_resume_path_tests claude_native_export_path_tests PROPERTIES
        TIMEOUT 60 LABELS "resume;export;filesystem;packaged-adapter")
endif()
get_directory_property(_provider_tests TESTS)
if(_provider_tests)
    set_property(TEST ${_provider_tests} APPEND PROPERTY LABELS "cli-addon;provider-contract")
endif()
