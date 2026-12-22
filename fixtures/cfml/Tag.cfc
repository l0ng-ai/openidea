<cfcomponent displayname="Greeter" output="false">
    <cfimport taglib="/tags" prefix="t">
    <cfproperty name="greeting" type="string" default="Hello">

    <cffunction name="init" access="public" returntype="Greeter">
        <cfargument name="greeting" type="string" required="false">
        <cfset variables.greeting = arguments.greeting>
        <cfreturn this>
    </cffunction>

    <cffunction name="greet" access="public" returntype="string">
        <cfargument name="name" type="string" required="true">
        <cfif len(arguments.name)>
            <cfreturn "#variables.greeting#, #arguments.name#!">
        <cfelse>
            <cfreturn variables.greeting>
        </cfif>
    </cffunction>
</cfcomponent>
